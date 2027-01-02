import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { FileText, Plus, X } from 'lucide-react'
import { useTranslation } from '@/lib/i18n/runtime'
import { CodeOfficialIcon } from '@/lib/code-official-icons'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { computeTabDisambiguations, getTabTransformX, reorderTabsById } from '../document-tabs'
import { createAgentAttachment } from '@/lib/agent-attachments'
import {
  clearAgentAttachmentDropHover,
  commitAgentAttachmentDrop,
  startPointerDrag,
  updateAgentAttachmentDropHover,
  type PointerDragHandle,
} from '@/lib/pointer-drag'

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

function isNodeInsideElement(container: HTMLElement | null, node: EventTarget | null): boolean {
  if (!container || !node) return false
  if (node === container) return true
  return typeof container.contains === 'function' && container.contains(node as Node)
}

function isDialogElement(node: EventTarget | null): boolean {
  if (!node || typeof node !== 'object') return false
  const el = node as Partial<Element>
  if (typeof el.closest === 'function') {
    return Boolean(el.closest('[role="dialog"], [role="alertdialog"], dialog'))
  }
  return false
}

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

function KindIcon({ tab }: { tab: DocumentTabBarItem }) {
  if (tab.kind === 'word') {
    return <FileTypeBadge label="W" title="Word" backgroundColor="#2b579a" foregroundColor="#fff" fileType="word" />
  }
  if (tab.kind === 'excel') {
    return <FileTypeBadge label="X" title="Excel" backgroundColor="#107c41" foregroundColor="#fff" fileType="excel" />
  }
  if (tab.kind === 'slide') {
    return <FileTypeBadge label="P" title="PowerPoint" backgroundColor="#d24726" foregroundColor="#fff" fileType="powerpoint" />
  }
  if (tab.kind === 'pdf') {
    return <FileTypeBadge label="PDF" title="PDF" backgroundColor="#b00a0f" foregroundColor="#fff" fileType="pdf" />
  }
  if (tab.kind === 'text') {
    const markdown = /\.(?:md|markdown)$/i.test(tab.path ?? tab.name)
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
  if (tab.kind === 'code') {
    return <CodeOfficialIcon filePath={tab.path ?? tab.name} size={DOCUMENT_TAB_ICON_SIZE} className="shrink-0" />
  }
  if (tab.kind === 'unknown') {
    return <FileText size={DOCUMENT_TAB_ICON_SIZE} className="shrink-0 text-muted-foreground" />
  }
  return null
}

/**
 * Block / Pill styled document tab bar with fluid displacement animation and horizontal scrolling.
 * Features:
 * - Single-row horizontally scrollable tab strip with pinned new-tab button.
 * - Rich hover tooltip displaying full file name, path, and unsaved state when hovering a tab.
 * - Discrete block/pill cards with right-side close button, keyboard close, and middle-click close.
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
  const dropTargetIdRef = useRef<string | null>(null)
  const activeDragRef = useRef<PointerDragHandle | null>(null)
  const tabListRef = useRef<HTMLDivElement | null>(null)
  const stripRef = useRef<HTMLDivElement | null>(null)
  const tabElementsRef = useRef<Map<string, HTMLDivElement>>(new Map())
  const tabRefCallbacksRef = useRef<Map<string, (el: HTMLDivElement | null) => void>>(new Map())
  const focusFrameRef = useRef<number | null>(null)
  const pendingCloseFocusRef = useRef<{ closedId: string; fallbackId: string | null } | null>(null)
  const hasTabs = tabs.length > 0

  const getTabRefCallback = useCallback((tabId: string) => {
    let callback = tabRefCallbacksRef.current.get(tabId)
    if (!callback) {
      callback = (el: HTMLDivElement | null) => {
        if (el) tabElementsRef.current.set(tabId, el)
        else tabElementsRef.current.delete(tabId)
      }
      tabRefCallbacksRef.current.set(tabId, callback)
    }
    return callback
  }, [])

  useEffect(() => {
    const liveIds = new Set(tabs.map((tab) => tab.id))
    for (const id of tabRefCallbacksRef.current.keys()) {
      if (!liveIds.has(id)) {
        tabRefCallbacksRef.current.delete(id)
      }
    }
  }, [tabs])

  const scheduleTabFocus = useCallback((tabId: string, options?: { scrollIntoView?: boolean }) => {
    if (focusFrameRef.current !== null) {
      cancelAnimationFrame(focusFrameRef.current)
      focusFrameRef.current = null
    }
    focusFrameRef.current = requestAnimationFrame(() => {
      focusFrameRef.current = null
      const el = tabElementsRef.current.get(tabId)
      if (!el) return
      el.focus({ preventScroll: true })
      if (options?.scrollIntoView) {
        el.scrollIntoView?.({
          block: 'nearest',
          inline: 'nearest',
        })
      }
    })
  }, [])

  useEffect(() => () => {
    if (focusFrameRef.current !== null) {
      cancelAnimationFrame(focusFrameRef.current)
      focusFrameRef.current = null
    }
    if (activeDragRef.current) {
      activeDragRef.current.cancel()
      activeDragRef.current = null
    }
  }, [])

  useEffect(() => {
    const strip = stripRef.current
    if (!strip) return

    const onWheel = (event: WheelEvent) => {
      if (strip.scrollWidth <= strip.clientWidth) return
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
      event.preventDefault()
      const maxScrollLeft = strip.scrollWidth - strip.clientWidth
      strip.scrollLeft = Math.max(0, Math.min(maxScrollLeft, strip.scrollLeft + event.deltaY))
    }

    strip.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      strip.removeEventListener('wheel', onWheel)
    }
  }, [hasTabs])

  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return

    const onFocusIn = (event: FocusEvent) => {
      if (!pendingCloseFocusRef.current) return
      const target = event.target
      if (!target || target === document.body || target === document.documentElement) return
      if (isNodeInsideElement(tabListRef.current, target)) return
      if (isDialogElement(target)) return
      pendingCloseFocusRef.current = null
    }

    document.addEventListener('focusin', onFocusIn, true)
    return () => {
      document.removeEventListener('focusin', onFocusIn, true)
    }
  }, [])

  useEffect(() => {
    if (!activeTabId) return
    tabElementsRef.current.get(activeTabId)?.scrollIntoView?.({
      block: 'nearest',
      inline: 'nearest',
    })
  }, [activeTabId])

  useEffect(() => {
    const pending = pendingCloseFocusRef.current
    if (!pending) return
    if (tabs.some((tab) => tab.id === pending.closedId)) return
    pendingCloseFocusRef.current = null
    if (tabs.length === 0) return
    const activeEl = typeof document !== 'undefined' ? document.activeElement : null
    const canHandoffFocus =
      activeEl == null
      || activeEl === document.body
      || activeEl === document.documentElement
      || isNodeInsideElement(tabListRef.current, activeEl)
    if (!canHandoffFocus) return
    const targetId = pending.fallbackId && tabs.some((tab) => tab.id === pending.fallbackId)
      ? pending.fallbackId
      : tabs[0].id
    scheduleTabFocus(targetId)
  }, [tabs, scheduleTabFocus])

  const requestCloseTab = useCallback(
    (tabId: string) => {
      const tabEl = tabElementsRef.current.get(tabId)
      const activeEl = typeof document !== 'undefined' ? document.activeElement : null
      const tabHasFocus = Boolean(
        tabEl
        && activeEl
        && (activeEl === tabEl || (typeof tabEl.contains === 'function' && tabEl.contains(activeEl as Node))),
      )
      if (tabHasFocus) {
        const index = tabs.findIndex((tab) => tab.id === tabId)
        const fallbackId = index >= 0 && tabs.length > 1
          ? (tabs[index + 1]?.id ?? tabs[index - 1]?.id ?? null)
          : null
        pendingCloseFocusRef.current = { closedId: tabId, fallbackId }
      } else {
        pendingCloseFocusRef.current = null
      }
      onClose(tabId)
    },
    [onClose, tabs],
  )

  const commitReorder = useCallback(
    (fromId: string, toId: string) => {
      if (fromId === toId) return
      const next = reorderTabsById(tabs, fromId, toId)
      if (next.every((tab, index) => tab.id === tabs[index]?.id)) return
      onReorder(next.map((tab) => tab.id))
    },
    [onReorder, tabs],
  )

  const clearPointerDragState = useCallback(() => {
    dragIdRef.current = null
    dropTargetIdRef.current = null
    activeDragRef.current = null
    setDraggingId(null)
    setDropTargetId(null)
    setTabWidths({})
  }, [])

  const onTabPointerDown = (event: ReactPointerEvent<HTMLDivElement>, tabId: string) => {
    if (event.button !== 0) {
      return
    }
    if (typeof Element !== 'undefined' && event.target instanceof Element && event.target.closest('button')) {
      return
    }

    const tab = tabs.find((candidate) => candidate.id === tabId)
    let attachments: ReturnType<typeof createAgentAttachment>[] = []
    let tabSnapshots: Array<{ id: string; left: number; right: number }> = []
    let initialScrollLeft = 0

    const handle = startPointerDrag(event, {
      preview: tab ? { label: tab.name } : undefined,
      onStart: () => {
        dragIdRef.current = tabId
        dropTargetIdRef.current = tabId
        setDraggingId(tabId)
        setDropTargetId(tabId)

        // Snapshot measured widths and initial horizontal bounds for fluid displacement calculations
        const widths: Record<string, number> = {}
        const snapshots: Array<{ id: string; left: number; right: number }> = []
        initialScrollLeft = stripRef.current?.scrollLeft ?? 0
        for (const candidate of tabs) {
          const el = tabElementsRef.current.get(candidate.id)
          if (!el) {
            continue
          }
          widths[candidate.id] = el.offsetWidth
          const rect = el.getBoundingClientRect()
          snapshots.push({
            id: candidate.id,
            left: rect.left,
            right: rect.right,
          })
        }
        tabSnapshots = snapshots
        setTabWidths(widths)

        attachments = []
        if (tab?.path) {
          try {
            attachments = [createAgentAttachment(tab.path, 'tab')]
          } catch (error) {
            console.warn('[DocumentTabBar] Tab attachment drag unavailable without file grant:', error)
          }
        }
      },
      onMove: (state) => {
        const overChat = updateAgentAttachmentDropHover(
          state.clientX,
          state.clientY,
          attachments.length > 0,
        )
        if (overChat) {
          if (dropTargetIdRef.current !== null) {
            dropTargetIdRef.current = null
            setDropTargetId(null)
          }
          return
        }

        const strip = stripRef.current
        const stripRect = strip?.getBoundingClientRect()
        if (
          stripRect
          && stripRect.height > 0
          && (state.clientY < stripRect.top - 48 || state.clientY > stripRect.bottom + 48)
        ) {
          if (dropTargetIdRef.current !== null) {
            dropTargetIdRef.current = null
            setDropTargetId(null)
          }
          return
        }

        const currentScrollLeft = strip?.scrollLeft ?? initialScrollLeft
        const adjustedX = state.clientX + (currentScrollLeft - initialScrollLeft)
        let matchedId: string | null = null
        let nearestId: string | null = null
        let nearestDist = Number.POSITIVE_INFINITY

        for (const snap of tabSnapshots) {
          if (snap.right <= snap.left) {
            continue
          }
          if (adjustedX >= snap.left && adjustedX <= snap.right) {
            matchedId = snap.id
            break
          }
          const center = (snap.left + snap.right) / 2
          const dist = Math.abs(adjustedX - center)
          if (dist < nearestDist) {
            nearestDist = dist
            nearestId = snap.id
          }
        }

        const nextTargetId = matchedId ?? nearestId
        if (nextTargetId !== dropTargetIdRef.current) {
          dropTargetIdRef.current = nextTargetId
          setDropTargetId(nextTargetId)
        }
      },
      onDrop: (state) => {
        const fromId = dragIdRef.current
        const targetId = dropTargetIdRef.current
        const droppedOnChat = attachments.length > 0
          && commitAgentAttachmentDrop(state.clientX, state.clientY, attachments)
        clearPointerDragState()
        if (!droppedOnChat && fromId && targetId && fromId !== targetId) {
          commitReorder(fromId, targetId)
        }
      },
      onCancel: () => {
        clearAgentAttachmentDropHover()
        clearPointerDragState()
      },
    })

    activeDragRef.current = handle
  }

  const focusTabAt = (index: number) => {
    if (index < 0 || index >= tabs.length) return
    pendingCloseFocusRef.current = null
    const tab = tabs[index]
    onSelect(tab.id)
    scheduleTabFocus(tab.id)
  }

  const onTabKeyDown = (event: ReactKeyboardEvent, tabId: string) => {
    if (event.target !== event.currentTarget) return
    const index = tabs.findIndex((tab) => tab.id === tabId)
    if (index < 0) return

    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      pendingCloseFocusRef.current = null
      onSelect(tabId)
      return
    }
    // Ctrl+Shift+Arrow: move tab in the strip (keyboard reorder). This must be
    // checked before the plain arrow-key branches, which would otherwise intercept
    // the same keys and switch tabs instead of reordering.
    if (event.ctrlKey && event.shiftKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
      event.preventDefault()
      const targetIndex = event.key === 'ArrowLeft' ? index - 1 : index + 1
      if (targetIndex < 0 || targetIndex >= tabs.length) return
      commitReorder(tabId, tabs[targetIndex].id)
      scheduleTabFocus(tabId, { scrollIntoView: true })
      return
    }
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault()
      focusTabAt((index + 1) % tabs.length)
      return
    }
    if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault()
      focusTabAt((index - 1 + tabs.length) % tabs.length)
      return
    }
    if (event.key === 'Home') {
      event.preventDefault()
      focusTabAt(0)
      return
    }
    if (event.key === 'End') {
      event.preventDefault()
      focusTabAt(tabs.length - 1)
      return
    }
  }

  if (tabs.length === 0) return null

  const hasActiveDrag = Boolean(draggingId && dropTargetId && draggingId !== dropTargetId)
  const draggingFromIndex = hasActiveDrag ? tabs.findIndex((tab) => tab.id === draggingId) : -1
  const dropTargetIndex = hasActiveDrag ? tabs.findIndex((tab) => tab.id === dropTargetId) : -1
  const disambiguations = computeTabDisambiguations(tabs)

  return (
    <TooltipProvider delayDuration={200}>
      <div
        ref={tabListRef}
        className="flex min-h-[38px] shrink-0 items-center gap-1.5 border-b border-border bg-muted/40 px-2 select-none"
        role="tablist"
        aria-label={t('notepad.documentTabs')}
        data-testid={testId}
        dir="ltr"
      >
        <div
          ref={stripRef}
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto overflow-y-hidden py-1 [scrollbar-width:thin] [&::-webkit-scrollbar]:h-1.5 [&::-webkit-scrollbar-track]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-muted-foreground/30 hover:[&::-webkit-scrollbar-thumb]:bg-muted-foreground/50"
          data-testid={`${testId}-strip`}
        >
          {tabs.map((tab, index) => {
            const active = tab.id === activeTabId
            const isDragging = draggingId === tab.id
            const isDropTarget = dropTargetId === tab.id && draggingId !== null && draggingId !== tab.id
            const offsetX = getTabTransformX(
              tab.id,
              index,
              draggingId,
              dropTargetId,
              tabs,
              tabWidths,
              4,
              draggingFromIndex,
              dropTargetIndex,
            )

            const disambiguation = disambiguations[tab.id]
            const accessibleTabName = disambiguation ? `${tab.name} (${disambiguation})` : tab.name

            return (
              <Tooltip key={tab.id} open={draggingId ? false : undefined}>
                <TooltipTrigger asChild>
                  <div
                    ref={getTabRefCallback(tab.id)}
                    role="tab"
                    aria-selected={active}
                    tabIndex={active ? 0 : -1}
                    data-document-tab-id={tab.id}
                    data-agent-attachment-path={tab.path}
                    data-testid={`document-tab-${tab.id}`}
                    style={{
                      transform: offsetX ? `translate3d(${offsetX}px, 0, 0)` : undefined,
                      transition: draggingId
                        ? 'transform 180ms cubic-bezier(0.25, 1, 0.5, 1), opacity 150ms ease, background-color 150ms ease'
                        : 'background-color 120ms ease, border-color 120ms ease, box-shadow 120ms ease',
                    }}
                    className={cn(
                      'group relative flex h-[30px] flex-1 min-w-[112px] max-w-[200px] shrink-0 cursor-grab items-center gap-1.5 rounded-lg border px-2.5 text-xs transition-all active:cursor-grabbing select-none',
                      draggingId !== null && 'will-change-transform',
                      active
                        ? 'border-border bg-card text-card-foreground font-medium shadow-xs'
                        : 'border-transparent bg-secondary/60 text-muted-foreground hover:bg-secondary hover:text-foreground hover:border-border/40',
                      isDragging && 'opacity-30 border-dashed border-primary/50 bg-primary/5 scale-[0.98]',
                      isDropTarget && 'ring-1 ring-inset ring-primary/80',
                    )}
                    onClick={() => {
                      pendingCloseFocusRef.current = null
                      onSelect(tab.id)
                    }}
                    onMouseDown={(event: ReactMouseEvent<HTMLDivElement>) => {
                      if (event.button === 1) {
                        event.preventDefault()
                      }
                    }}
                    onAuxClick={(event: ReactMouseEvent<HTMLDivElement>) => {
                      if (event.button !== 1) return
                      event.preventDefault()
                      requestCloseTab(tab.id)
                    }}
                    onKeyDown={(event) => onTabKeyDown(event, tab.id)}
                    onPointerDown={(event) => onTabPointerDown(event, tab.id)}
                  >
                    <div className="flex shrink-0 items-center justify-center">
                      {showKindIcons ? <KindIcon tab={tab} /> : null}
                    </div>
                    <span className="flex min-w-0 flex-1 items-baseline gap-1 overflow-hidden text-xs">
                      <span className="min-w-0 shrink truncate">{tab.name}</span>
                      {disambiguation ? (
                        <span
                          className="min-w-0 max-w-[45%] shrink-0 truncate text-[11px] font-normal text-muted-foreground/80"
                          data-testid={`document-tab-disambiguation-${tab.id}`}
                        >
                          {disambiguation}
                        </span>
                      ) : null}
                    </span>
                    <div className="relative flex h-full w-[18px] shrink-0 items-center justify-center -mr-0.5">
                      <button
                        type="button"
                        className={cn(
                          'group/btn relative flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full',
                          tab.dirty
                            ? 'opacity-85 hover:opacity-100 hover:bg-red-500/20 text-foreground hover:text-red-600 dark:hover:text-red-400'
                            : active
                              ? 'opacity-70 hover:opacity-100 hover:bg-red-500/20 text-foreground hover:text-red-600 dark:hover:text-red-400'
                              : 'opacity-0 group-hover:opacity-60 focus-visible:opacity-100 hover:!opacity-100 hover:bg-red-500/20 text-muted-foreground hover:text-red-600 dark:hover:text-red-400',
                        )}
                        aria-label={t('notepad.closeFile', { name: accessibleTabName })}
                        title={tab.dirty ? `${t('notepad.unsaved')} - ${t('notepad.closeTabShortcut')}` : t('notepad.closeTabShortcut')}
                        draggable={false}
                        onClick={(event) => {
                          event.stopPropagation()
                          requestCloseTab(tab.id)
                        }}
                        onPointerDown={(event) => {
                          event.stopPropagation()
                        }}
                        onMouseDown={(event) => {
                          if (event.button === 1) event.preventDefault()
                          event.stopPropagation()
                        }}
                      >
                        {tab.dirty ? (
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
                      <span className="truncate">{tab.name}</span>
                      {tab.dirty ? (
                        <span className="text-[12.5px] text-amber-500 font-normal">
                          ({t('notepad.unsaved')})
                        </span>
                      ) : null}
                    </div>
                    {tab.path && tab.path !== tab.name ? (
                      <div className="truncate text-[12.5px] text-muted-foreground font-mono" dir="rtl">
                        <span dir="ltr">{tab.path}</span>
                      </div>
                    ) : null}
                  </div>
                </TooltipContent>
              </Tooltip>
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
