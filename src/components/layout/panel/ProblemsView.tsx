import { useEffect, useMemo, useRef, useState } from 'react'
import { CircleAlert, CircleCheck, Info, TriangleAlert } from 'lucide-react'
import { useTranslation } from '@/lib/i18n/runtime'
import { WaitingText } from '@/components/ui/animated-ellipsis'
import { useEditorStore } from '@/stores/editor.store'
import { usePanelStore } from '@/stores/panel.store'

export const PROBLEMS_ROW_HEIGHT_PX = 24
export const PROBLEMS_OVERSCAN_ROWS = 8
export const PROBLEMS_DEFAULT_VIEWPORT_HEIGHT_PX = 240

export interface ProblemsWindow {
  startIndex: number
  endIndex: number
  topSpacerPx: number
  bottomSpacerPx: number
}

export function computeProblemsWindow(
  totalCount: number,
  scrollTop: number,
  viewportHeight: number,
): ProblemsWindow {
  if (totalCount <= 0) {
    return {
      startIndex: 0,
      endIndex: 0,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
    }
  }
  const effectiveViewportHeight =
    viewportHeight > 0 ? viewportHeight : PROBLEMS_DEFAULT_VIEWPORT_HEIGHT_PX
  const maxScrollTop = Math.max(0, totalCount * PROBLEMS_ROW_HEIGHT_PX - effectiveViewportHeight)
  const clampedScrollTop = Math.min(Math.max(0, scrollTop), maxScrollTop)
  const visibleStart = Math.floor(clampedScrollTop / PROBLEMS_ROW_HEIGHT_PX)
  const visibleCount = Math.max(1, Math.ceil(effectiveViewportHeight / PROBLEMS_ROW_HEIGHT_PX))
  const startIndex = Math.max(0, visibleStart - PROBLEMS_OVERSCAN_ROWS)
  const endIndex = Math.min(totalCount, visibleStart + visibleCount + PROBLEMS_OVERSCAN_ROWS)

  return {
    startIndex,
    endIndex,
    topSpacerPx: startIndex * PROBLEMS_ROW_HEIGHT_PX,
    bottomSpacerPx: Math.max(0, (totalCount - endIndex) * PROBLEMS_ROW_HEIGHT_PX),
  }
}

interface MarkerItem {
  id: string
  severity: number
  line: number
  column: number
  message: string
  source: string
}

interface MonacoMarkerLike {
  resource: { path: string; toString: () => string }
  severity: number
  startLineNumber: number
  startColumn: number
  message: string
  source?: string | null
}

interface MonacoDisposableLike {
  dispose: () => void
}

export interface MonacoMarkersModule {
  editor: {
    getModelMarkers: (filter: Record<string, unknown>) => readonly MonacoMarkerLike[]
    onDidChangeMarkers: (listener: (resources: readonly unknown[]) => void) => MonacoDisposableLike
  }
  Uri: {
    file: (path: string) => { path: string }
  }
}

export interface ProblemsViewProps {
  onCountChange: (count: number) => void
  loadMonaco?: () => Promise<MonacoMarkersModule>
  retryDelayMs?: number
}

const defaultLoadMonaco = (): Promise<MonacoMarkersModule> => import('@/lightweight-office/utils/monaco-core')

function shouldRefreshForResources(
  resources: readonly unknown[] | undefined,
  currentFile: string | null,
  monacoModule: MonacoMarkersModule,
): boolean {
  if (!currentFile) return true
  if (!Array.isArray(resources) || resources.length === 0) return false
  const currentPath = monacoModule.Uri.file(currentFile).path
  for (let i = 0; i < resources.length; i += 1) {
    const resource = resources[i]
    if (typeof resource === 'string') {
      if (resource === currentPath || monacoModule.Uri.file(resource).path === currentPath) {
        return true
      }
      continue
    }
    if (
      typeof resource !== 'object' ||
      resource === null ||
      typeof (resource as { path?: unknown }).path !== 'string'
    ) {
      return true
    }
    if ((resource as { path: string }).path === currentPath) {
      return true
    }
  }
  return false
}

function areMarkerItemsEqual(prev: MarkerItem[], next: MarkerItem[]): boolean {
  if (prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    const a = prev[i]
    const b = next[i]
    if (
      a.id !== b.id ||
      a.severity !== b.severity ||
      a.line !== b.line ||
      a.column !== b.column ||
      a.message !== b.message ||
      a.source !== b.source
    ) {
      return false
    }
  }
  return true
}

function severityName(severity: number): 'error' | 'warning' | 'info' | 'hint' {
  if (severity === 8) return 'error'
  if (severity === 4) return 'warning'
  if (severity === 2) return 'info'
  return 'hint'
}

export function ProblemsView({
  onCountChange,
  loadMonaco = defaultLoadMonaco,
  retryDelayMs = 2000,
}: ProblemsViewProps) {
  const { t } = useTranslation()
  const currentFile = useEditorStore((s) => s.currentFile)
  const navigateToLine = usePanelStore((s) => s.navigateToLine)
  const [items, setItems] = useState<MarkerItem[]>([])
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(0)
  const currentFileRef = useRef<string | null>(currentFile)
  currentFileRef.current = currentFile
  const itemsRef = useRef<MarkerItem[]>(items)
  const loadingRef = useRef(loading)
  const refreshRef = useRef<(() => void) | null>(null)
  const retryRef = useRef<() => void>(() => {})
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    let cancelled = false
    let retryTimer: number | undefined
    let refreshRafId: number | null = null
    let failureCount = 0
    let loadedMonaco: MonacoMarkersModule | null = null
    let markerSubscription: MonacoDisposableLike | null = null
    let connectInFlight = false
    // A dynamic import only rejects on a real chunk-load failure (offline,
    // broken deploy). After a few consecutive failures leave the spinner and
    // surface an error with retry instead of polling indefinitely.
    const MAX_FAILURES = 3

    const clearRetryTimer = () => {
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer)
        retryTimer = undefined
      }
    }

    const cancelScheduledRefresh = () => {
      if (refreshRafId !== null) {
        if (typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
          window.cancelAnimationFrame(refreshRafId)
        } else if (typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(refreshRafId)
        }
        refreshRafId = null
      }
    }

    const isHidden = () =>
      typeof document !== 'undefined' && document.visibilityState === 'hidden'

    const refresh = () => {
      if (cancelled || !loadedMonaco || isHidden()) return
      cancelScheduledRefresh()
      const all = loadedMonaco.editor.getModelMarkers({})
      // 与 CodeEditor 创建模型时保持一致：用 monaco.Uri.file 归一化路径，
      // 统一 Windows（C:\...）与 Unix（/...）规则，避免双斜杠导致全部过滤。
      const activeFile = currentFileRef.current
      const currentPath = activeFile
        ? loadedMonaco.Uri.file(activeFile).path
        : null
      const markers = currentPath
        ? all.filter((marker) => marker.resource.path === currentPath)
        : all
      const sorted = [...markers].sort(
        (a, b) => b.severity - a.severity || a.startLineNumber - b.startLineNumber,
      )
      const nextItems: MarkerItem[] = sorted.map((marker) => ({
        id: `${marker.resource.toString()}:${marker.startLineNumber}:${marker.startColumn}:${marker.message}`,
        severity: marker.severity,
        line: marker.startLineNumber,
        column: marker.startColumn,
        message: marker.message,
        source: marker.source || 'monaco',
      }))
      if (!areMarkerItemsEqual(itemsRef.current, nextItems)) {
        itemsRef.current = nextItems
        setItems(nextItems)
      }
      if (loadingRef.current) {
        loadingRef.current = false
        setLoading(false)
      }
    }

    const scheduleRefresh = () => {
      if (cancelled || !loadedMonaco || isHidden()) return
      if (refreshRafId !== null) return
      const raf =
        typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
          ? window.requestAnimationFrame.bind(window)
          : typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame
            : null
      if (!raf) {
        refresh()
        return
      }
      refreshRafId = raf(() => {
        refreshRafId = null
        refresh()
      })
    }

    const connect = async () => {
      if (cancelled || loadedMonaco || connectInFlight) return
      connectInFlight = true
      clearRetryTimer()
      try {
        const monacoModule = await loadMonaco()
        connectInFlight = false
        if (cancelled) return
        loadedMonaco = monacoModule
        failureCount = 0
        setLoadFailed(false)
        markerSubscription?.dispose()
        markerSubscription = monacoModule.editor.onDidChangeMarkers((resources) => {
          if (cancelled || !loadedMonaco || isHidden()) return
          if (!shouldRefreshForResources(resources, currentFileRef.current, loadedMonaco)) return
          scheduleRefresh()
        })
        if (!isHidden()) {
          refresh()
        }
      } catch {
        connectInFlight = false
        if (cancelled) return
        failureCount += 1
        if (failureCount >= MAX_FAILURES) {
          loadingRef.current = false
          setLoading(false)
          setLoadFailed(true)
        } else if (!isHidden()) {
          retryTimer = window.setTimeout(() => {
            retryTimer = undefined
            void connect()
          }, retryDelayMs)
        }
      }
    }

    const onVisibilityChange = () => {
      if (cancelled) return
      if (isHidden()) {
        cancelScheduledRefresh()
        return
      }
      if (loadedMonaco) {
        cancelScheduledRefresh()
        refresh()
      } else if (failureCount < MAX_FAILURES) {
        void connect()
      }
    }

    refreshRef.current = refresh

    retryRef.current = () => {
      clearRetryTimer()
      cancelScheduledRefresh()
      failureCount = 0
      setLoadFailed(false)
      loadingRef.current = true
      setLoading(true)
      if (loadedMonaco) {
        refresh()
      } else {
        void connect()
      }
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange)
    }

    void connect()
    return () => {
      cancelled = true
      clearRetryTimer()
      cancelScheduledRefresh()
      markerSubscription?.dispose()
      markerSubscription = null
      loadedMonaco = null
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      refreshRef.current = null
      retryRef.current = () => {}
    }
  }, [loadMonaco, retryDelayMs])

  useEffect(() => {
    currentFileRef.current = currentFile
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0
    }
    setScrollTop((prev) => (prev === 0 ? prev : 0))
    refreshRef.current?.()
  }, [currentFile])

  useEffect(() => {
    onCountChange(items.length)
  }, [items.length, onCountChange])

  useEffect(() => {
    if (loading || loadFailed) return
    const el = scrollContainerRef.current
    if (!el) return
    const updateHeight = () => {
      const next = el.clientHeight
      setViewportHeight((prev) => (prev === next ? prev : next))
    }
    updateHeight()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(updateHeight)
    observer.observe(el)
    return () => observer.disconnect()
  }, [loading, loadFailed])

  const { startIndex, endIndex, topSpacerPx } = useMemo(
    () => computeProblemsWindow(items.length, scrollTop, viewportHeight),
    [items.length, scrollTop, viewportHeight],
  )
  const visibleItems = useMemo(
    () => items.slice(startIndex, endIndex),
    [items, startIndex, endIndex],
  )

  if (loading) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center text-xs text-muted-foreground">
        <WaitingText text={t('bottomPanel.loading')} />
      </div>
    )
  }

  if (loadFailed) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-3 text-xs text-muted-foreground">
        <CircleAlert className="h-4 w-4 text-amber-600 dark:text-amber-400" />
        <span>{t('bottomPanel.problemsLoadFailed')}</span>
        <button
          type="button"
          className="rounded border border-border px-2 py-0.5 text-[11px] hover:bg-accent"
          onClick={() => retryRef.current()}
        >
          {t('presentationViewer.retry')}
        </button>
      </div>
    )
  }

  const totalHeight = items.length * PROBLEMS_ROW_HEIGHT_PX

  return (
    <div
      ref={scrollContainerRef}
      className="min-h-0 flex-1 overflow-auto"
      onScroll={(event) => {
        const nextTop = event.currentTarget.scrollTop
        const nextHeight = event.currentTarget.clientHeight
        setScrollTop((prev) => (prev === nextTop ? prev : nextTop))
        if (nextHeight > 0) {
          setViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight))
        }
      }}
      data-testid="problems-list-viewport"
    >
      {items.length === 0 ? (
        <div className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
          <CircleCheck className="h-3.5 w-3.5 text-green-600 dark:text-green-500" />
          {t('bottomPanel.problemsNone')}
        </div>
      ) : (
        <div style={{ height: totalHeight, position: 'relative' }}>
          <div style={{ transform: `translateY(${topSpacerPx}px)` }}>
            {visibleItems.map((item) => {
              const kind = severityName(item.severity)
              const Icon = kind === 'error'
                ? CircleAlert
                : kind === 'warning'
                  ? TriangleAlert
                  : Info
              const color = kind === 'error'
                ? 'text-red-600 dark:text-red-400'
                : kind === 'warning'
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-blue-600 dark:text-blue-400'
              return (
                <button
                  type="button"
                  key={item.id}
                  style={{ height: PROBLEMS_ROW_HEIGHT_PX }}
                  className="flex w-full items-center gap-2 px-3 text-left text-xs hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
                  onClick={() => navigateToLine(item.line, item.column, currentFile ?? undefined)}
                >
                  <Icon className={`h-3.5 w-3.5 shrink-0 ${color}`} />
                  <span className="min-w-0 flex-1 truncate text-foreground" title={item.message}>
                    {item.message}
                  </span>
                  <span className="shrink-0 text-[11px] text-muted-foreground">{item.line}:{item.column}</span>
                  <span className="shrink-0 text-[10px] uppercase text-muted-foreground">{item.source}</span>
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
