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

function OutputView() {
  const { t } = useTranslation()
  const outputText = usePanelStore((s) => s.outputText)

  return (
    <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap px-3 py-2 font-mono text-xs leading-5">
      {outputText || t('bottomPanel.noOutput')}
    </pre>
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
  const referenceCount = usePanelStore((s) => s.references.length)
  const clearOutput = usePanelStore((s) => s.clearOutput)
  const clearConsole = useDebugStore((s) => s.clearConsole)
  const hasConsoleLines = useDebugStore((s) =>
    open && tab === 'debug-console' ? s.consoleLines.length > 0 : false,
  )
  const hasOutputText = usePanelStore((s) =>
    open && tab === 'output' ? Boolean(s.outputText) : false,
  )
  const debugStatus = useDebugStore((s) => s.status)
  const [problemCount, setProblemCount] = useState(0)
  const [copyOutputFailed, setCopyOutputFailed] = useState(false)
  const [hasOpenedTerminal, setHasOpenedTerminal] = useState(() => open && tab === 'terminal')
  const copyOutputTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const dragHeightRef = useRef<number | null>(null)
  const tabButtonRefs = useRef<Partial<Record<BottomPanelTab, HTMLButtonElement | null>>>({})

  useEffect(() => {
    if (open && tab === 'terminal') {
      setHasOpenedTerminal(true)
    }
  }, [open, tab])
  const onResizeMove = useCallback((event: MouseEvent) => {
    const next = window.innerHeight - event.clientY
    // 小窗口下比例上限可能小于最小高度，用 max 保证下限不被上限吞掉。
    const maxAllowed = Math.max(PANEL_MIN_HEIGHT, window.innerHeight * PANEL_MAX_HEIGHT_RATIO)
    const clamped = Math.min(Math.max(next, PANEL_MIN_HEIGHT), maxAllowed)
    if (dragHeightRef.current === clamped) return
    dragHeightRef.current = clamped
    if (panelRef.current) {
      panelRef.current.style.height = `${clamped}px`
    }
  }, [])
  const onResizeEnd = useCallback(() => {
    const finalHeight = dragHeightRef.current
    dragHeightRef.current = null
    if (finalHeight !== null) {
      setHeight(finalHeight)
      if (panelRef.current && usePanelStore.getState().open) {
        panelRef.current.style.height = `${usePanelStore.getState().height}px`
      }
    }
  }, [setHeight])
  const onResizeCancel = useCallback(() => {
    dragHeightRef.current = null
    if (panelRef.current) {
      const state = usePanelStore.getState()
      panelRef.current.style.height = state.open ? `${state.height}px` : '0px'
    }
  }, [])
  const { start: startResize } = useDocumentDrag(onResizeMove, {
    onEnd: onResizeEnd,
    onCancel: onResizeCancel,
  })

  useEffect(() => () => {
    if (copyOutputTimerRef.current) clearTimeout(copyOutputTimerRef.current)
  }, [])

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
    if (referenceCount > 0) {
      items.push({
        id: 'references',
        label: `${t('bottomPanel.references')} (${referenceCount})`,
        icon: <Copy className="h-3.5 w-3.5" />,
      })
    }
    return items
  }, [t, referenceCount])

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
      ref={panelRef}
      className={`${open ? 'flex' : 'hidden'} shrink-0 flex-col border-t bg-card text-foreground`}
      style={{ height: open ? height : 0 }}
      data-testid="bottom-panel"
    >
        <div
          className="h-[4px] shrink-0 cursor-ns-resize bg-transparent hover:bg-primary/40 active:bg-primary/60"
          onMouseDown={(event) => {
            event.preventDefault()
            startResize()
          }}
          data-testid="bottom-panel-resize-handle"
        />
        <div className="flex h-7 shrink-0 items-center border-b px-2">
          <div
            role="tablist"
            aria-label={t('bottomPanel.terminal')}
            className="flex h-full items-center"
          >
            {tabs.map((item, index) => {
              const active = tab === item.id
              return (
                <button
                  ref={(node) => { tabButtonRefs.current[item.id] = node }}
                  id={`bottom-panel-tab-${item.id}`}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-controls={`bottom-panel-tabpanel-${item.id}`}
                  tabIndex={active ? 0 : -1}
                  key={item.id}
                  className={`flex h-full items-center gap-1.5 border-b-2 px-2 text-xs outline-none transition-colors focus-visible:ring-1 focus-visible:ring-ring ${
                    active
                      ? 'border-primary bg-accent/50 font-medium text-foreground'
                      : 'border-transparent text-muted-foreground hover:text-foreground'
                  }`}
                  onClick={() => setTab(item.id)}
                  onKeyDown={(event) => {
                    let nextIndex: number | null = null
                    if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length
                    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length
                    else if (event.key === 'Home') nextIndex = 0
                    else if (event.key === 'End') nextIndex = tabs.length - 1
                    if (nextIndex === null) return
                    event.preventDefault()
                    const nextTab = tabs[nextIndex]
                    if (!nextTab) return
                    setTab(nextTab.id)
                    tabButtonRefs.current[nextTab.id]?.focus()
                  }}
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
          </div>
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
                      disabled={!hasOutputText}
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
                disabled={!hasConsoleLines}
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
        <div
          id={`bottom-panel-tabpanel-${tab}`}
          role="tabpanel"
          aria-labelledby={`bottom-panel-tab-${tab}`}
          className="flex min-h-0 flex-1 flex-col overflow-hidden"
        >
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
