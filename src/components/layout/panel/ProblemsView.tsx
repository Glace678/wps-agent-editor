import { useEffect, useRef, useState } from 'react'
import { CircleAlert, CircleCheck, Info, TriangleAlert } from 'lucide-react'
import { useTranslation } from '@/lib/i18n/runtime'
import { WaitingText } from '@/components/ui/animated-ellipsis'
import { useEditorStore } from '@/stores/editor.store'
import { usePanelStore } from '@/stores/panel.store'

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

const ROW_HEIGHT = 24
const OVERSCAN = 8
const DEFAULT_VIEWPORT_HEIGHT = 240

function matchesActiveResource(
  resources: readonly unknown[],
  currentPath: string,
  monacoModule: MonacoMarkersModule,
): boolean {
  if (!Array.isArray(resources) || resources.length === 0) return false
  for (let i = 0; i < resources.length; i += 1) {
    const resource = resources[i]
    if (!resource) continue
    if (typeof resource === 'string') {
      if (resource === currentPath || monacoModule.Uri.file(resource).path === currentPath) {
        return true
      }
      continue
    }
    if (
      typeof resource === 'object' &&
      'path' in resource &&
      typeof (resource as { path?: unknown }).path === 'string' &&
      (resource as { path: string }).path === currentPath
    ) {
      return true
    }
  }
  return false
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
  const [firstVisibleRow, setFirstVisibleRow] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(0)
  const currentFileRef = useRef<string | null>(currentFile)
  currentFileRef.current = currentFile
  const itemsRef = useRef<MarkerItem[]>(items)
  const loadingRef = useRef(loading)
  const viewportHeightRef = useRef(viewportHeight)
  viewportHeightRef.current = viewportHeight
  const firstVisibleRowRef = useRef(firstVisibleRow)
  firstVisibleRowRef.current = firstVisibleRow
  const latestScrollTopRef = useRef(0)
  const scrollRafRef = useRef<number | null>(null)
  const refreshRef = useRef<(() => void) | null>(null)
  const retryRef = useRef<() => void>(() => {})
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)

  const cancelScrollRaf = () => {
    if (scrollRafRef.current !== null) {
      window.cancelAnimationFrame(scrollRafRef.current)
      scrollRafRef.current = null
    }
  }

  useEffect(() => {
    let cancelled = false
    let retryTimer: number | undefined
    let rafId: number | null = null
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
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId)
        rafId = null
      }
    }

    const isHidden = () =>
      typeof document !== 'undefined' && document.visibilityState === 'hidden'

    const refresh = () => {
      if (cancelled || !loadedMonaco || isHidden()) return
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
      if (rafId !== null) return
      rafId = window.requestAnimationFrame(() => {
        rafId = null
        refresh()
      })
    }

    refreshRef.current = () => {
      cancelScheduledRefresh()
      refresh()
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
          const activeFile = currentFileRef.current
          if (activeFile) {
            const currentPath = loadedMonaco.Uri.file(activeFile).path
            if (!matchesActiveResource(resources, currentPath, loadedMonaco)) return
          }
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

    retryRef.current = () => {
      cancelScheduledRefresh()
      clearRetryTimer()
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
      cancelScheduledRefresh()
      clearRetryTimer()
      markerSubscription?.dispose()
      markerSubscription = null
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      refreshRef.current = null
      retryRef.current = () => {}
    }
  }, [loadMonaco, retryDelayMs])

  useEffect(() => {
    currentFileRef.current = currentFile
    cancelScrollRaf()
    latestScrollTopRef.current = 0
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0
    }
    if (firstVisibleRowRef.current !== 0) {
      firstVisibleRowRef.current = 0
      setFirstVisibleRow(0)
    }
    refreshRef.current?.()
  }, [currentFile])

  useEffect(() => {
    onCountChange(items.length)
  }, [items.length, onCountChange])

  useEffect(() => {
    const el = scrollContainerRef.current
    if (!el) {
      return () => {
        cancelScrollRaf()
      }
    }

    let resizeRafId: number | null = null
    let pendingHeight: number | null = null

    const commitHeight = (rawHeight: number) => {
      const next = Math.round(rawHeight)
      if (viewportHeightRef.current === next) {
        return
      }
      viewportHeightRef.current = next
      setViewportHeight(next)
    }

    const cancelResizeRaf = () => {
      if (resizeRafId !== null) {
        window.cancelAnimationFrame(resizeRafId)
        resizeRafId = null
      }
    }

    commitHeight(el.clientHeight)

    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver((entries) => {
        const entryHeight = entries[0]?.contentRect?.height
        pendingHeight = typeof entryHeight === 'number' && Number.isFinite(entryHeight)
          ? entryHeight
          : el.clientHeight
        if (resizeRafId !== null) {
          return
        }
        resizeRafId = window.requestAnimationFrame(() => {
          resizeRafId = null
          const nextHeight = pendingHeight !== null ? pendingHeight : el.clientHeight
          pendingHeight = null
          commitHeight(nextHeight)
        })
      })
      observer.observe(el)
    }

    return () => {
      cancelScrollRaf()
      cancelResizeRaf()
      observer?.disconnect()
    }
  }, [loading, loadFailed])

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

  const effectiveViewportHeight = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT
  const totalHeight = items.length * ROW_HEIGHT
  const maxScrollTop = Math.max(0, totalHeight - effectiveViewportHeight)
  const clampedScrollTop = Math.min(firstVisibleRow * ROW_HEIGHT, maxScrollTop)
  const firstVisibleIndex = Math.floor(clampedScrollTop / ROW_HEIGHT)
  const visibleCount = Math.ceil(effectiveViewportHeight / ROW_HEIGHT)
  const startIndex = Math.max(0, firstVisibleIndex - OVERSCAN)
  const endIndex = Math.min(items.length, firstVisibleIndex + visibleCount + OVERSCAN)
  const visibleItems = items.slice(startIndex, endIndex)
  const offsetY = startIndex * ROW_HEIGHT

  return (
    <div
      ref={scrollContainerRef}
      className="min-h-0 flex-1 overflow-auto"
      onScroll={(event) => {
        latestScrollTopRef.current = event.currentTarget.scrollTop
        if (scrollRafRef.current !== null) {
          return
        }
        scrollRafRef.current = window.requestAnimationFrame(() => {
          scrollRafRef.current = null
          const effectiveHeight = viewportHeightRef.current > 0
            ? viewportHeightRef.current
            : DEFAULT_VIEWPORT_HEIGHT
          const maxTop = Math.max(0, itemsRef.current.length * ROW_HEIGHT - effectiveHeight)
          const clampedTop = Math.min(Math.max(0, latestScrollTopRef.current), maxTop)
          const nextRow = Math.floor(clampedTop / ROW_HEIGHT)
          if (firstVisibleRowRef.current !== nextRow) {
            firstVisibleRowRef.current = nextRow
            setFirstVisibleRow(nextRow)
          }
        })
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
          <div style={{ transform: `translateY(${offsetY}px)` }}>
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
                  style={{ height: ROW_HEIGHT }}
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
