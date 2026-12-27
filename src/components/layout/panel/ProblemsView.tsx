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

const defaultLoadMonaco = (): Promise<MonacoMarkersModule> => import('monaco-editor')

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
  const itemsRef = useRef<MarkerItem[]>(items)
  const loadingRef = useRef(loading)
  const retryRef = useRef<() => void>(() => {})

  useEffect(() => {
    let cancelled = false
    let retryTimer: number | undefined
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

    const isHidden = () =>
      typeof document !== 'undefined' && document.visibilityState === 'hidden'

    const refresh = () => {
      if (cancelled || !loadedMonaco || isHidden()) return
      const all = loadedMonaco.editor.getModelMarkers({})
      // 与 CodeEditor 创建模型时保持一致：用 monaco.Uri.file 归一化路径，
      // 统一 Windows（C:\...）与 Unix（/...）规则，避免双斜杠导致全部过滤。
      const currentPath = currentFile
        ? loadedMonaco.Uri.file(currentFile).path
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
        markerSubscription = monacoModule.editor.onDidChangeMarkers(() => {
          refresh()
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
      if (cancelled || isHidden()) return
      if (loadedMonaco) {
        refresh()
      } else if (failureCount < MAX_FAILURES) {
        void connect()
      }
    }

    retryRef.current = () => {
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
      clearRetryTimer()
      markerSubscription?.dispose()
      markerSubscription = null
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange)
      }
      retryRef.current = () => {}
    }
  }, [currentFile, loadMonaco, retryDelayMs])

  useEffect(() => {
    onCountChange(items.length)
  }, [items.length, onCountChange])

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

  return (
    <div className="min-h-0 flex-1 overflow-auto">
      {items.length === 0 ? (
        <div className="flex items-center gap-2 px-3 py-2 text-xs text-muted-foreground">
          <CircleCheck className="h-3.5 w-3.5 text-green-600 dark:text-green-500" />
          {t('bottomPanel.problemsNone')}
        </div>
      ) : (
        items.map((item) => {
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
              className="flex w-full items-start gap-2 px-3 py-1 text-left text-xs hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
              onClick={() => navigateToLine(item.line, item.column, currentFile ?? undefined)}
            >
              <Icon className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${color}`} />
              <span className="min-w-0 flex-1 break-words text-foreground">{item.message}</span>
              <span className="shrink-0 text-[11px] text-muted-foreground">{item.line}:{item.column}</span>
              <span className="shrink-0 text-[10px] uppercase text-muted-foreground">{item.source}</span>
            </button>
          )
        })
      )}
    </div>
  )
}
