import { desktopApi } from '@/platform'
import { memo, useEffect, useRef, useState, type MutableRefObject, type UIEvent } from 'react'
import { Bug, ChevronRight } from 'lucide-react'
import { useTranslation } from '@/lib/i18n/runtime'
import { useDebugStore, type DebugConsoleLine } from '@/stores/debug.store'
import { usePanelStore } from '@/stores/panel.store'
import { isSamePath } from '@/lib/path'
import { isImeComposing } from '@/lib/ime'

const ESTIMATED_LINE_HEIGHT_PX = 20
const FALLBACK_VIEWPORT_HEIGHT_PX = 240
const OVERSCAN_LINES = 30
const BOTTOM_PIN_THRESHOLD_PX = 24

interface ConsoleWindow {
  startIndex: number
  endIndex: number
  topSpacerPx: number
  bottomSpacerPx: number
}

function computeConsoleWindow(
  totalCount: number,
  scrollTop: number,
  viewportHeight: number,
): ConsoleWindow {
  if (totalCount <= 0) {
    return { startIndex: 0, endIndex: 0, topSpacerPx: 0, bottomSpacerPx: 0 }
  }
  const effectiveHeight = viewportHeight > 0 ? viewportHeight : FALLBACK_VIEWPORT_HEIGHT_PX
  const clampedScrollTop = Math.max(0, scrollTop)
  const visibleCount = Math.max(1, Math.ceil(effectiveHeight / ESTIMATED_LINE_HEIGHT_PX))
  const maxVisibleStart = Math.max(0, totalCount - visibleCount)
  const visibleStart = Math.min(maxVisibleStart, Math.floor(clampedScrollTop / ESTIMATED_LINE_HEIGHT_PX))
  const startIndex = Math.max(0, visibleStart - OVERSCAN_LINES)
  const endIndex = Math.min(totalCount, visibleStart + visibleCount + OVERSCAN_LINES)
  return {
    startIndex,
    endIndex,
    topSpacerPx: startIndex * ESTIMATED_LINE_HEIGHT_PX,
    bottomSpacerPx: Math.max(0, (totalCount - endIndex) * ESTIMATED_LINE_HEIGHT_PX),
  }
}

const DebugSidebar = memo(function DebugSidebar() {
  const { t } = useTranslation()
  const status = useDebugStore((s) => s.status)
  const sessionFile = useDebugStore((s) => s.sessionFile)
  const frames = useDebugStore((s) => s.frames)
  const variables = useDebugStore((s) => s.variables)
  const breakpoints = useDebugStore((s) => s.breakpoints)
  const navigateToLine = usePanelStore((s) => s.navigateToLine)

  const breakpointEntries = Object.entries(breakpoints)

  return (
    <aside className="w-60 shrink-0 overflow-auto border-r bg-black/[0.02] dark:bg-white/[0.02]" data-testid="debug-panel-sidebar">
      {status === 'idle' ? (
        <div className="flex flex-col items-center gap-2 px-4 py-6 text-center text-xs text-muted-foreground">
          <Bug className="h-5 w-5 opacity-40" />
          <p>{t('bottomPanel.debugNotRunning')}</p>
          <p className="text-[11px]">{t('bottomPanel.debugStartHint')}</p>
        </div>
      ) : (
        <>
          <section className="border-b">
            <h3 className="flex items-center gap-1 px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
              <ChevronRight className="h-3 w-3" />
              {t('bottomPanel.variables')}
            </h3>
            <div className="pb-1">
              {variables.length === 0 && (
                <p className="px-3 py-1 text-[11px] text-muted-foreground">
                  {t('bottomPanel.noVariables')}
                </p>
              )}
              {variables.map((variable) => (
                <div key={variable.name} className="flex items-start gap-2 px-3 py-0.5 text-xs">
                  <span className="shrink-0 font-mono text-primary">{variable.name}</span>
                  <span className="min-w-0 break-all font-mono text-foreground/80">{variable.value}</span>
                </div>
              ))}
            </div>
          </section>
          <section className="border-b">
            <h3 className="flex items-center gap-1 px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
              <ChevronRight className="h-3 w-3" />
              {t('bottomPanel.callStack')}
            </h3>
            <div className="pb-1">
              {frames.length === 0 && (
                <p className="px-3 py-1 text-[11px] text-muted-foreground">{t('bottomPanel.noFrames')}</p>
              )}
              {frames.map((frame) => {
                const sameFile = sessionFile && frame.file && isSamePath(frame.file, sessionFile)
                const fileName = frame.file.split(/[/\\]/).pop() || frame.file
                return (
                  <button
                    type="button"
                    key={frame.index}
                    className="flex w-full items-start gap-2 px-3 py-0.5 text-left text-xs hover:bg-black/[0.06] dark:hover:bg-white/[0.08] disabled:opacity-50"
                    disabled={!sameFile}
                    onClick={() => navigateToLine(frame.line, frame.column)}
                    title={frame.file}
                  >
                    <span className="max-w-[40%] truncate font-mono">{frame.name}</span>
                    <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">
                      {fileName}:{frame.line}
                    </span>
                  </button>
                )
              })}
            </div>
          </section>
          <section>
            <h3 className="flex items-center gap-1 px-3 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
              <ChevronRight className="h-3 w-3" />
              {t('bottomPanel.breakpoints')}
            </h3>
            <div className="pb-1">
              {breakpointEntries.length === 0 && (
                <p className="px-3 py-1 text-[11px] text-muted-foreground">{t('bottomPanel.noBreakpoints')}</p>
              )}
              {breakpointEntries.map(([file, lines]) => (
                <div key={file} className="px-3 py-0.5">
                  <p className="truncate text-[11px] text-muted-foreground">
                    {file.split(/[/\\]/).pop()}
                  </p>
                  <div className="flex flex-wrap gap-1 py-0.5">
                    {lines.map((line) => (
                      <button
                        type="button"
                        key={line}
                        className="rounded bg-black/[0.06] px-1.5 py-0.5 font-mono text-[11px] hover:bg-black/[0.1] dark:bg-white/[0.08] dark:hover:bg-white/[0.14]"
                        onClick={() => navigateToLine(line, 1, file)}
                      >
                        {line}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </section>
        </>
      )}
    </aside>
  )
})

const DebugConsoleLineRow = memo(function DebugConsoleLineRow({ line }: { line: DebugConsoleLine }) {
  return (
    <div
      className={`whitespace-pre-wrap break-all ${
        line.kind === 'err'
          ? 'text-red-600 dark:text-red-400'
          : line.kind === 'eval'
            ? 'text-blue-700 dark:text-blue-300'
            : line.kind === 'system'
              ? 'text-muted-foreground italic'
              : 'text-foreground/90'
      }`}
    >
      {line.text}
    </div>
  )
})

const DebugConsoleOutput = memo(function DebugConsoleOutput({
  isPinnedToBottomRef,
}: {
  isPinnedToBottomRef: MutableRefObject<boolean>
}) {
  const { t } = useTranslation()
  const consoleLines = useDebugStore((s) => s.consoleLines)
  const status = useDebugStore((s) => s.status)
  const scrollRef = useRef<HTMLDivElement>(null)
  const scrollRafRef = useRef<number | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(FALLBACK_VIEWPORT_HEIGHT_PX)

  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const measure = () => {
      const nextHeight = el.clientHeight > 0 ? el.clientHeight : FALLBACK_VIEWPORT_HEIGHT_PX
      setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const el = scrollRef.current
    if (consoleLines.length === 0) {
      if (scrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(scrollRafRef.current)
        scrollRafRef.current = null
      }
      isPinnedToBottomRef.current = true
      if (el && el.scrollTop !== 0) {
        el.scrollTop = 0
      }
      setScrollTop(0)
      return
    }
    if (!el || !isPinnedToBottomRef.current) return
    if (scrollRafRef.current !== null) return

    const flushScroll = () => {
      scrollRafRef.current = null
      const target = scrollRef.current
      if (!target || !isPinnedToBottomRef.current) return
      target.scrollTop = target.scrollHeight
      const nextScrollTop = target.scrollTop
      setScrollTop((prev) => (prev === nextScrollTop ? prev : nextScrollTop))
    }

    if (typeof requestAnimationFrame === 'function') {
      scrollRafRef.current = requestAnimationFrame(flushScroll)
    } else {
      flushScroll()
    }
  }, [consoleLines, status, isPinnedToBottomRef])

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(scrollRafRef.current)
        scrollRafRef.current = null
      }
    }
  }, [])

  const handleScroll = (event: UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget
    const nextScrollTop = el.scrollTop
    const distanceFromBottom = el.scrollHeight - nextScrollTop - el.clientHeight
    isPinnedToBottomRef.current = distanceFromBottom <= BOTTOM_PIN_THRESHOLD_PX
    setScrollTop((prev) => (prev === nextScrollTop ? prev : nextScrollTop))
  }

  const windowSlice = computeConsoleWindow(consoleLines.length, scrollTop, viewportHeight)
  const visibleLines = consoleLines.slice(windowSlice.startIndex, windowSlice.endIndex)

  return (
    <div
      ref={scrollRef}
      onScroll={handleScroll}
      className="min-h-0 flex-1 overflow-auto px-3 py-2 font-mono text-xs leading-5"
      data-testid="debug-console-output"
    >
      {consoleLines.length === 0 ? (
        <p className="text-muted-foreground">{t('bottomPanel.debugConsoleEmpty')}</p>
      ) : (
        <>
          {windowSlice.topSpacerPx > 0 && (
            <div aria-hidden="true" style={{ height: windowSlice.topSpacerPx }} />
          )}
          {visibleLines.map((line) => (
            <DebugConsoleLineRow key={line.id} line={line} />
          ))}
          {windowSlice.bottomSpacerPx > 0 && (
            <div aria-hidden="true" style={{ height: windowSlice.bottomSpacerPx }} />
          )}
        </>
      )}
    </div>
  )
})

const DebugReplInput = memo(function DebugReplInput({
  isPinnedToBottomRef,
}: {
  isPinnedToBottomRef: MutableRefObject<boolean>
}) {
  const { t } = useTranslation()
  const status = useDebugStore((s) => s.status)
  const sessionId = useDebugStore((s) => s.sessionId)
  const kind = useDebugStore((s) => s.kind)
  const [input, setInput] = useState('')

  const canEvaluate = status === 'paused' || status === 'running'
  const evaluate = () => {
    const expression = input.trim()
    if (!expression || !canEvaluate || !sessionId) return
    setInput('')
    isPinnedToBottomRef.current = true
    useDebugStore.getState().addConsoleLine({ kind: 'eval', text: `> ${expression}` })
    // The eval result arrives via a routed debug event; if the invoke itself rejects
    // (e.g. the debug session died between commands), surface it as a console line
    // instead of leaving the printed "> expr" hanging with no output.
    void desktopApi.process
      .debugEvaluate(sessionId, expression, crypto.randomUUID())
      .catch((evaluateError) => {
        if (useDebugStore.getState().sessionId !== sessionId) return
        console.error('[DebugConsoleView] debugEvaluate failed:', evaluateError)
        useDebugStore.getState().addConsoleLine({
          kind: 'err',
          text: String(evaluateError instanceof Error ? evaluateError.message : evaluateError),
        })
      })
  }

  return (
    <div className="flex shrink-0 items-center gap-2 border-t px-3 py-1.5">
      <span className={`font-mono text-xs ${status === 'paused' ? 'text-amber-600 dark:text-amber-400' : 'text-green-600 dark:text-green-400'}`}>
        {kind === 'python' ? '>>>' : '>'}
      </span>
      <input
        className="min-w-0 flex-1 border-0 bg-transparent font-mono text-xs outline-none"
        placeholder={status === 'idle' ? t('bottomPanel.debugConsoleIdle') : t('bottomPanel.debugConsolePlaceholder')}
        value={input}
        disabled={!canEvaluate}
        onChange={(event) => setInput(event.target.value)}
        onKeyDown={(event) => {
          if (isImeComposing(event)) return
          if (event.key === 'Enter') evaluate()
        }}
        aria-label={t('bottomPanel.debugConsolePlaceholder')}
      />
    </div>
  )
})

export function DebugConsoleView() {
  const isPinnedToBottomRef = useRef(true)

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      <DebugSidebar />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <DebugConsoleOutput isPinnedToBottomRef={isPinnedToBottomRef} />
        <DebugReplInput isPinnedToBottomRef={isPinnedToBottomRef} />
      </div>
    </div>
  )
}
