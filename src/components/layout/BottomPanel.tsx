import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Bug,
  ChevronDown,
  CircleAlert,
  Copy,
  SquareTerminal,
  Terminal,
  Trash2,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { useTranslation } from '@/lib/i18n/runtime'
import { usePanelStore, type BottomPanelTab, PANEL_MAX_HEIGHT_RATIO, PANEL_MIN_HEIGHT } from '@/stores/panel.store'
import { useDebugStore } from '@/stores/debug.store'
import { useDocumentDrag } from '@/hooks/use-pointer-drag'

// Must stay in sync with TERMINAL_KILL_ACTIVE_EVENT in ./panel/TerminalView.tsx
// without statically importing TerminalView into the initial boot chunk.
const TERMINAL_KILL_ACTIVE_EVENT = 'wae:terminal-kill-active'

const ProblemsView = lazy(() =>
  import('./panel/ProblemsView').then((mod) => ({ default: mod.ProblemsView })),
)
const DebugConsoleView = lazy(() =>
  import('./panel/DebugConsoleView').then((mod) => ({ default: mod.DebugConsoleView })),
)
const TerminalView = lazy(() =>
  import('./panel/TerminalView').then((mod) => ({ default: mod.TerminalView })),
)
const ReferencesView = lazy(() =>
  import('./panel/ReferencesView').then((mod) => ({ default: mod.ReferencesView })),
)

export const OUTPUT_WINDOW_LINE_THRESHOLD = 400
export const OUTPUT_WINDOW_CHAR_THRESHOLD = 65_536
export const OUTPUT_ROW_HEIGHT_PX = 20
export const OUTPUT_OVERSCAN_LINES = 40
const DEFAULT_OUTPUT_VIEWPORT_HEIGHT_PX = 240

export interface OutputWindowRange {
  startIndex: number
  endIndex: number
  topSpacerHeight: number
  bottomSpacerHeight: number
  clampedScrollTop: number
}

export function shouldWindowOutput(text: string): { windowed: boolean; lines: string[] } {
  if (!text) return { windowed: false, lines: [] }
  if (text.length > OUTPUT_WINDOW_CHAR_THRESHOLD) {
    return { windowed: true, lines: text.split('\n') }
  }
  const lines = text.split('\n')
  if (lines.length > OUTPUT_WINDOW_LINE_THRESHOLD) {
    return { windowed: true, lines }
  }
  return { windowed: false, lines: [] }
}

export function computeOutputWindow(
  totalLines: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number = OUTPUT_ROW_HEIGHT_PX,
  overscan: number = OUTPUT_OVERSCAN_LINES,
): OutputWindowRange {
  if (totalLines <= 0) {
    return {
      startIndex: 0,
      endIndex: 0,
      topSpacerHeight: 0,
      bottomSpacerHeight: 0,
      clampedScrollTop: 0,
    }
  }
  const safeViewport = viewportHeight > 0 ? viewportHeight : DEFAULT_OUTPUT_VIEWPORT_HEIGHT_PX
  const totalHeight = totalLines * rowHeight
  const maxScrollTop = Math.max(0, totalHeight - safeViewport)
  const rawScrollTop = Number.isFinite(scrollTop) ? scrollTop : 0
  const clampedScrollTop = Math.min(Math.max(0, rawScrollTop), maxScrollTop)
  const firstVisible = Math.floor(clampedScrollTop / rowHeight)
  const visibleCount = Math.ceil(safeViewport / rowHeight)
  const startIndex = Math.max(0, firstVisible - overscan)
  const endIndex = Math.min(totalLines, firstVisible + visibleCount + overscan)
  return {
    startIndex,
    endIndex,
    topSpacerHeight: startIndex * rowHeight,
    bottomSpacerHeight: Math.max(0, totalLines - endIndex) * rowHeight,
    clampedScrollTop,
  }
}

export function computeClampedPanelHeight(clientY: number, viewportHeight: number): number {
  const next = viewportHeight - clientY
  // 小窗口下比例上限可能小于最小高度，用 max 保证下限不被上限吞掉。
  const maxAllowed = Math.max(PANEL_MIN_HEIGHT, viewportHeight * PANEL_MAX_HEIGHT_RATIO)
  return Math.min(Math.max(next, PANEL_MIN_HEIGHT), maxAllowed)
}

export interface PanelResizeDragControllerDeps {
  getViewportHeight: () => number
  setHeight: (height: number, options?: { persist?: boolean }) => void
  persistHeight: () => void
  requestFrame?: (cb: () => void) => number
  cancelFrame?: (id: number) => void
  addDragEndListeners?: (onEnd: () => void) => () => void
}

export function createPanelResizeDragController(deps: PanelResizeDragControllerDeps) {
  let pendingClientY: number | null = null
  let rafId: number | null = null
  let detachDragEnd: (() => void) | null = null

  const flush = () => {
    rafId = null
    if (pendingClientY === null) return
    const clientY = pendingClientY
    pendingClientY = null
    const clamped = computeClampedPanelHeight(clientY, deps.getViewportHeight())
    deps.setHeight(clamped, { persist: false })
  }

  const cancelPendingFrame = () => {
    if (rafId !== null) {
      deps.cancelFrame?.(rafId)
      rafId = null
    }
  }

  const detachListeners = () => {
    detachDragEnd?.()
    detachDragEnd = null
  }

  const finish = () => {
    detachListeners()
    cancelPendingFrame()
    flush()
    deps.persistHeight()
  }

  const onMove = (clientY: number) => {
    pendingClientY = clientY
    if (!deps.requestFrame) {
      flush()
      return
    }
    if (rafId !== null) return
    rafId = deps.requestFrame(() => {
      flush()
    })
  }

  const begin = () => {
    detachListeners()
    if (deps.addDragEndListeners) {
      detachDragEnd = deps.addDragEndListeners(finish)
    }
  }

  const dispose = () => {
    detachListeners()
    cancelPendingFrame()
    pendingClientY = null
  }

  return { begin, onMove, finish, dispose }
}

function OutputView() {
  const { t } = useTranslation()
  const outputText = usePanelStore((s) => s.outputText)
  const { windowed, lines } = useMemo(() => shouldWindowOutput(outputText), [outputText])
  const viewportRef = useRef<HTMLDivElement | null>(null)
  const scrollRafRef = useRef<number | null>(null)
  const prevLineCountRef = useRef(0)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(DEFAULT_OUTPUT_VIEWPORT_HEIGHT_PX)

  useEffect(() => {
    const prevCount = prevLineCountRef.current
    prevLineCountRef.current = lines.length
    if (!windowed || lines.length === 0 || lines.length < prevCount) {
      if (viewportRef.current) {
        viewportRef.current.scrollTop = 0
      }
      setScrollTop(0)
    }
  }, [windowed, lines.length])

  useEffect(() => {
    if (!windowed) return
    const el = viewportRef.current
    if (!el) return
    const updateHeight = () => {
      if (el.clientHeight > 0) {
        setViewportHeight(el.clientHeight)
      }
    }
    updateHeight()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(updateHeight)
    observer.observe(el)
    return () => observer.disconnect()
  }, [windowed])

  useEffect(() => () => {
    if (scrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(scrollRafRef.current)
      scrollRafRef.current = null
    }
  }, [])

  const handleScroll = useCallback((event: React.UIEvent<HTMLDivElement>) => {
    const nextScrollTop = event.currentTarget.scrollTop
    if (typeof requestAnimationFrame !== 'function') {
      setScrollTop(nextScrollTop)
      return
    }
    if (scrollRafRef.current !== null) return
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null
      const el = viewportRef.current
      setScrollTop(el ? el.scrollTop : nextScrollTop)
    })
  }, [])

  if (!windowed) {
    return (
      <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap px-3 py-2 font-mono text-xs leading-5">
        {outputText || t('bottomPanel.noOutput')}
      </pre>
    )
  }

  const { startIndex, endIndex, topSpacerHeight, bottomSpacerHeight } = computeOutputWindow(
    lines.length,
    scrollTop,
    viewportHeight,
  )
  const visibleLines = lines.slice(startIndex, endIndex)

  return (
    <div
      ref={viewportRef}
      onScroll={handleScroll}
      className="min-h-0 flex-1 overflow-auto px-3 py-2 font-mono text-xs leading-5"
      data-testid="bottom-panel-output-windowed"
    >
      {topSpacerHeight > 0 && (
        <div style={{ height: topSpacerHeight }} aria-hidden="true" />
      )}
      <div className="min-w-max whitespace-pre">
        {visibleLines.map((line, offset) => (
          <div
            key={startIndex + offset}
            className="h-5 leading-5"
            style={{ height: OUTPUT_ROW_HEIGHT_PX }}
          >
            {line}
          </div>
        ))}
      </div>
      {bottomSpacerHeight > 0 && (
        <div style={{ height: bottomSpacerHeight }} aria-hidden="true" />
      )}
    </div>
  )
}

// Mount lazy TerminalView initially inactive and flip `active` on the next
// commit so React 18 StrictMode's mount -> unmount -> remount cycle completes
// with 0 sessions instead of spawning and killing a transient PTY session.
function LazyTerminalHost({ active }: { active: boolean }) {
  const [mounted, setMounted] = useState(false)
  useEffect(() => {
    setMounted(true)
  }, [])
  return <TerminalView active={mounted && active} />
}

export function BottomPanel() {
  const { t } = useTranslation()
  const open = usePanelStore((s) => s.open)
  const tab = usePanelStore((s) => s.tab)
  const height = usePanelStore((s) => s.height)
  const setTab = usePanelStore((s) => s.setTab)
  const setOpen = usePanelStore((s) => s.setOpen)
  const setHeight = usePanelStore((s) => s.setHeight)
  const persistHeight = usePanelStore((s) => s.persistHeight)
  const references = usePanelStore((s) => s.references)
  const clearOutput = usePanelStore((s) => s.clearOutput)
  const clearConsole = useDebugStore((s) => s.clearConsole)
  const consoleLines = useDebugStore((s) => s.consoleLines)
  const debugStatus = useDebugStore((s) => s.status)
  const [problemCount, setProblemCount] = useState(0)
  const [copyOutputFailed, setCopyOutputFailed] = useState(false)
  const [hasOpenedTerminal, setHasOpenedTerminal] = useState(() => open && tab === 'terminal')
  const copyOutputTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (open && tab === 'terminal') {
      setHasOpenedTerminal(true)
    }
  }, [open, tab])
  const resizeController = useMemo(
    () =>
      createPanelResizeDragController({
        getViewportHeight: () => window.innerHeight,
        setHeight,
        persistHeight,
        requestFrame:
          typeof requestAnimationFrame === 'function'
            ? (cb) => requestAnimationFrame(cb)
            : undefined,
        cancelFrame:
          typeof cancelAnimationFrame === 'function'
            ? (id) => cancelAnimationFrame(id)
            : undefined,
        addDragEndListeners: (onEnd) => {
          document.addEventListener('mouseup', onEnd, { once: true })
          window.addEventListener('blur', onEnd, { once: true })
          return () => {
            document.removeEventListener('mouseup', onEnd)
            window.removeEventListener('blur', onEnd)
          }
        },
      }),
    [setHeight, persistHeight],
  )
  const onResizeMove = useCallback((event: MouseEvent) => {
    resizeController.onMove(event.clientY)
  }, [resizeController])
  const { start: startResize } = useDocumentDrag(onResizeMove)

  useEffect(() => () => {
    if (copyOutputTimerRef.current) clearTimeout(copyOutputTimerRef.current)
    resizeController.dispose()
  }, [resizeController])

  const handleCopyOutput = useCallback(async () => {
    const text = usePanelStore.getState().outputText
    if (!text) return
    const flashFailure = () => {
      setCopyOutputFailed(true)
      if (copyOutputTimerRef.current) clearTimeout(copyOutputTimerRef.current)
      copyOutputTimerRef.current = setTimeout(() => setCopyOutputFailed(false), 1800)
    }
    if (!navigator.clipboard?.writeText) {
      flashFailure()
      return
    }
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      flashFailure()
    }
  }, [])

  const tabs = useMemo(() => {
    const items: Array<{ id: BottomPanelTab; label: string; icon: React.ReactNode }> = [
      {
        id: 'problems',
        label: t('bottomPanel.problems'),
        icon: <CircleAlert className="h-3.5 w-3.5" />,
      },
      { id: 'output', label: t('bottomPanel.output'), icon: <Terminal className="h-3.5 w-3.5" /> },
      {
        id: 'debug-console',
        label: t('bottomPanel.debugConsole'),
        icon: <Bug className="h-3.5 w-3.5" />,
      },
      {
        id: 'terminal',
        label: t('bottomPanel.terminal'),
        icon: <SquareTerminal className="h-3.5 w-3.5" />,
      },
    ]
    if (references.length > 0) {
      items.push({
        id: 'references',
        label: `${t('bottomPanel.references')} (${references.length})`,
        icon: <Copy className="h-3.5 w-3.5" />,
      })
    }
    return items
  }, [t, references.length])

  if (!open && !hasOpenedTerminal) {
    return (
      <div
        className="hidden shrink-0 flex-col border-t bg-card text-foreground"
        style={{ height: 0 }}
        data-testid="bottom-panel"
      />
    )
  }

  return (
    <div
      className={`${open ? 'flex' : 'hidden'} shrink-0 flex-col border-t bg-card text-foreground`}
      style={{ height: open ? height : 0 }}
      data-testid="bottom-panel"
    >
        <div
          className="h-[4px] shrink-0 cursor-ns-resize bg-transparent hover:bg-primary/40 active:bg-primary/60"
          onMouseDown={(event) => {
            event.preventDefault()
            resizeController.begin()
            startResize()
          }}
          data-testid="bottom-panel-resize-handle"
        />
        <div className="flex h-7 shrink-0 items-center border-b px-2">
          {tabs.map((item) => {
            const active = tab === item.id
            return (
              <button
                type="button"
                key={item.id}
                className={`flex h-full items-center gap-1.5 border-b-2 px-2 text-xs transition-colors ${
                  active
                    ? 'border-primary bg-accent/50 font-medium text-foreground'
                    : 'border-transparent text-muted-foreground hover:text-foreground'
                }`}
                onClick={() => setTab(item.id)}
                data-testid={`bottom-tab-${item.id}`}
              >
                {item.icon}
                {item.label}
                {item.id === 'problems' && problemCount > 0 && (
                  <span className="text-[10px] text-muted-foreground">{problemCount}</span>
                )}
              </button>
            )
          })}
          <div className="ml-auto flex items-center gap-0.5">
            {tab === 'output' && (
              <>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7"
                  onClick={clearOutput}
                  aria-label={t('bottomPanel.clearOutput')}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
                <Tooltip open={copyOutputFailed}>
                  <TooltipTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      onClick={handleCopyOutput}
                      disabled={!usePanelStore.getState().outputText}
                      aria-label={t('bottomPanel.copyOutput')}
                    >
                      <Copy className="h-3.5 w-3.5" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top">{t('recentFiles.errorOperationFailed')}</TooltipContent>
                </Tooltip>
              </>
            )}
            {tab === 'debug-console' && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                onClick={clearConsole}
                disabled={consoleLines.length === 0}
                aria-label={t('bottomPanel.clearConsole')}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            )}
            {tab === 'references' && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7"
                onClick={() => {
                  usePanelStore.getState().setReferences('', [])
                  setTab('output')
                }}
                aria-label={t('bottomPanel.clearReferences')}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </Button>
            )}
            {tab === 'terminal' && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7"
                    onClick={() => window.dispatchEvent(new Event(TERMINAL_KILL_ACTIVE_EVENT))}
                    aria-label={t('bottomPanel.killTerminal')}
                  >
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">{t('bottomPanel.killTerminal')}</TooltipContent>
              </Tooltip>
            )}
            {debugStatus !== 'idle' && tab !== 'debug-console' && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="h-7 w-7"
                    onClick={() => setTab('debug-console')}
                    aria-label={t('bottomPanel.debugConsole')}
                  >
                    <Bug className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">{t('bottomPanel.debugConsole')}</TooltipContent>
              </Tooltip>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="h-7 w-7"
              onClick={() => setOpen(false)}
              aria-label={t('bottomPanel.closePanel')}
              data-testid="bottom-panel-close"
            >
              <ChevronDown className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {open && tab === 'problems' && (
            <Suspense fallback={<div className="flex-1" />}>
              <ProblemsView onCountChange={setProblemCount} />
            </Suspense>
          )}
          {open && tab === 'output' && <OutputView />}
          {open && tab === 'debug-console' && (
            <Suspense fallback={<div className="flex-1" />}>
              <DebugConsoleView />
            </Suspense>
          )}
          {hasOpenedTerminal && (
            <div className={tab === 'terminal' ? 'flex min-h-0 flex-1' : 'hidden'}>
              <Suspense fallback={<div className="flex-1" />}>
                <LazyTerminalHost active={open && tab === 'terminal'} />
              </Suspense>
            </div>
          )}
          {open && tab === 'references' && (
            <Suspense fallback={<div className="flex-1" />}>
              <ReferencesView />
            </Suspense>
          )}
        </div>
      </div>
  )
}
