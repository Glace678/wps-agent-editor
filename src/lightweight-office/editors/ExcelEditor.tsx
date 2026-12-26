import { desktopApi } from '@/platform'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import '../../../node_modules/@fortune-sheet/react/dist/index.css'
import '../fortune-sheet-theme.css'
import { Workbook } from '@fortune-sheet/react'
import type { WorkbookInstance } from '@fortune-sheet/react'
import type { Op, Sheet } from '@fortune-sheet/core'
import { useTranslation } from '@/lib/i18n/runtime'
import { WaitingText } from '@/components/ui/animated-ellipsis'
import { registerDocumentDirtyProbe, useEditorStore } from '@/stores/editor.store'
import type { DocumentEvent } from '@/types/document'
import { documentBridge } from '../agent/document-bridge'
import { parseA1Ref } from '../agent/excel-document-ops'
import { getExtension, readSpreadsheetBuffer, saveFileBuffer } from '../utils/file-io'
import { checkSaveConflict, type FileBaselineStat } from '../utils/save-conflict'
import { configureFortuneRendering, registerExcelRenderingShell } from '../utils/fortune-rendering'
import { authoredCells } from '../utils/excel-cell-data'
import { excelSheetsShareContentReferences, fingerprintExcelSheets } from '../utils/excel-dirty'
import { DEFAULT_SPREADSHEET_FONT_SIZE, csvBufferToSheets, sheetsToCsvBuffer, sheetsToXlsxBuffer, xlsxBufferToSheets } from '../utils/xlsx-convert'
import {
  getCachedWorkbookEntry,
  hasCachedWorkbookSheets,
  invalidateCachedWorkbookSheets,
  setCachedWorkbookSheets,
} from '../utils/xlsx-workbook-cache'
import { createFallbackSystemFontFaces, getCachedSystemFontFaces, loadSystemFontFaces, type SystemFontFace } from '../utils/system-fonts'
import { attachExcelLiveResize, type FortuneWorkbookApiLike } from '../utils/excel-live-resize'
import { attachExcelFrameScroll } from '../utils/excel-frame-scroll'
import { attachExcelToolbarPopupBoundary } from '../utils/excel-toolbar-popup-boundary'
import { useExcelToolbarColors } from './use-excel-toolbar-colors'
import { useExcelInputStyle } from './use-excel-input-style'
import { useExcelViewportLayout } from './use-excel-viewport-layout'
import { useExcelFontPickers } from './use-excel-font-pickers'

configureFortuneRendering()

interface ExcelEditorProps {
  filePath: string
  onReady: () => void
  onDirty: () => void
  onSaveSuccess: () => void
  onRegisterSave: (fn: (() => Promise<void>) | null) => void
}

const DIRTY_CHECK_SETTLE_MS = 120

const INITIAL_CONTENT_ROOT_PATHS = new Set([
  'data',
  'config',
  'name',
  'order',
  'hide',
  'frozen',
  'hyperlink',
  'images',
  'chart',
  'filter',
  'filter_select',
  'dataVerification',
  'luckysheet_conditionformat_save',
  'calcChain',
  'pivotTable',
])

const INITIAL_CONTENT_OPS = new Set([
  'insertRowCol',
  'deleteRowCol',
  'addSheet',
  'deleteSheet',
])

// --- color logic moved to utils/excel-color.ts ---
export function ExcelEditor({ filePath, onReady, onDirty, onSaveSuccess, onRegisterSave }: ExcelEditorProps) {
  const { language, t } = useTranslation()
  const setCurrentFile = useEditorStore((state) => state.setCurrentFile)
  const shellRef = useRef<HTMLDivElement>(null)
  const workbookRef = useRef<(WorkbookInstance & {
    setToolbarWidth?: (width: number | null) => void
    syncViewportSize?: (forceRedraw?: boolean) => void
  }) | null>(null)
  const savePathRef = useRef(filePath)
  // File stat captured at open/save; compared before overwriting to detect
  // an external modification (wps_04 F5).
  const baselineStatRef = useRef<FileBaselineStat | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  const readyRef = useRef(false)
  const mountedWorkbookRef = useRef(false)
  const loadGenerationRef = useRef(0)
  const saveChainRef = useRef<Promise<void>>(Promise.resolve())
  /** Ignore Fortune churn until the workbook has settled after open. */
  const suppressDirtyRef = useRef(true)
  /** Content fingerprint of the last saved / loaded workbook (not UI selection). */
  const baselineFingerprintRef = useRef('')
  const lastContentSnapshotRef = useRef<readonly Sheet[] | null>(null)
  const dirtyCheckTimerRef = useRef<number | null>(null)
  /** Tracks the 500ms post-mount baseline settle timer so it can be cancelled. */
  const baselineSettleTimerRef = useRef<number | null>(null)
  const dirtyReportedRef = useRef(false)
  const activeCellColorSyncRef = useRef<() => void>(() => {})
  const sheetsRef = useRef<Sheet[]>([])
  const onDirtyRef = useRef(onDirty)
  const onReadyRef = useRef(onReady)
  const translationRef = useRef(t)
  const [sheets, setSheets] = useState<Sheet[] | null>(null)
  const [watchInitialEdits, setWatchInitialEdits] = useState(true)
  const [error, setError] = useState(false)
  // Unblock initial <Workbook> mount: initialize synchronously from cached system
  // fonts (or immediate fallback) and hot-update Fortune's font catalog in-place
  // when async system font discovery finishes — zero remount, zero flicker.
  const fontLibraryReady = true
  const [fontFaces, setFontFaces] = useState<SystemFontFace[]>(() => {
    const initialFaces = getCachedSystemFontFaces(language) ?? createFallbackSystemFontFaces(language)
    configureFortuneRendering(initialFaces)
    return initialFaces
  })

  onDirtyRef.current = onDirty
  onReadyRef.current = onReady
  translationRef.current = t

  const cancelPendingDirtyCheck = useCallback(() => {
    if (dirtyCheckTimerRef.current === null) return
    window.clearTimeout(dirtyCheckTimerRef.current)
    dirtyCheckTimerRef.current = null
  }, [])

  const scheduleDirtyCheck = useCallback(() => {
    cancelPendingDirtyCheck()

    const run = () => {
      dirtyCheckTimerRef.current = null
      const resizeState = shellRef.current?.dataset.excelLiveResize
      if (resizeState && resizeState !== 'idle' && !resizeState.startsWith('rejected:')) {
        dirtyCheckTimerRef.current = window.setTimeout(run, DIRTY_CHECK_SETTLE_MS)
        return
      }
      if (suppressDirtyRef.current || dirtyReportedRef.current) return

      const nextFingerprint = fingerprintExcelSheets(sheetsRef.current)
      if (nextFingerprint === baselineFingerprintRef.current) return
      dirtyReportedRef.current = true
      onDirtyRef.current()
    }

    dirtyCheckTimerRef.current = window.setTimeout(run, DIRTY_CHECK_SETTLE_MS)
  }, [cancelPendingDirtyCheck])

  useEffect(() => () => cancelPendingDirtyCheck(), [cancelPendingDirtyCheck])

  const cancelBaselineSettle = useCallback(() => {
    if (baselineSettleTimerRef.current === null) return
    window.clearTimeout(baselineSettleTimerRef.current)
    baselineSettleTimerRef.current = null
  }, [])

  // Cancel the post-mount baseline settle timer on unmount.
  useEffect(() => () => cancelBaselineSettle(), [cancelBaselineSettle])

  const workbookLanguage = language === 'zh-CN'
    ? 'zh'
    : language === 'es' || language === 'ru'
      ? language
      : 'en'

  useEffect(() => {
    let cancelled = false
    const cachedFonts = getCachedSystemFontFaces(language)
    if (cachedFonts) {
      configureFortuneRendering(cachedFonts)
      setFontFaces(cachedFonts)
      return () => {
        cancelled = true
      }
    }

    const fallbackFonts = createFallbackSystemFontFaces(language)
    configureFortuneRendering(fallbackFonts)
    setFontFaces(fallbackFonts)
    void loadSystemFontFaces(language)
      .then((loadedFaces) => {
        if (cancelled) return
        configureFortuneRendering(loadedFaces)
        setFontFaces(loadedFaces)
      })
      .catch(() => {
        if (cancelled) return
        configureFortuneRendering(fallbackFonts)
        setFontFaces(fallbackFonts)
      })

    return () => {
      cancelled = true
    }
  }, [language])

  useEffect(() => {
    let cancelled = false
    setSheets(null)
    setWatchInitialEdits(true)
    setError(false)
    workbookRef.current = null
    readyRef.current = false
    mountedWorkbookRef.current = false
    suppressDirtyRef.current = true
    baselineFingerprintRef.current = ''
    lastContentSnapshotRef.current = null
    dirtyReportedRef.current = false
    cancelPendingDirtyCheck()
    cancelBaselineSettle()
    baselineStatRef.current = null
    documentBridge.clear()
    // F4: CSV files save back to their own .csv path (CSV serializer below);
    // only formats this app cannot write (xls/ods/…) are promoted to .xlsx.
    const sourceExtension = getExtension(filePath)
    savePathRef.current = sourceExtension === 'xlsx' || sourceExtension === 'csv'
      ? filePath
      : filePath.replace(/\.[^./\\]+$/i, '.xlsx')

    async function load() {
      try {
        // On a cold miss, overlap `stat` and `readSpreadsheetBuffer` IPCs in
        // parallel. When a cached workbook exists, `stat` first so a valid hit
        // skips reading and parsing the file completely.
        const mayHitCache = reloadToken === 0 && hasCachedWorkbookSheets(filePath)
        let openStat
        let prefetchedBuffer: ArrayBuffer | null = null
        if (mayHitCache) {
          openStat = await desktopApi.files.stat(filePath)
        } else {
          ;[openStat, prefetchedBuffer] = await Promise.all([
            desktopApi.files.stat(filePath),
            readSpreadsheetBuffer(filePath),
          ])
        }
        if (cancelled) {
          prefetchedBuffer = null
          return
        }
        if (openStat.exists) baselineStatRef.current = openStat

        const cachedHit = mayHitCache && openStat.exists
          ? getCachedWorkbookEntry(filePath, openStat)
          : null
        let loaded: Sheet[]
        let provisionalFingerprint: string
        if (cachedHit) {
          prefetchedBuffer = null
          loaded = cachedHit.sheets
          provisionalFingerprint = cachedHit.fingerprint ?? fingerprintExcelSheets(loaded)
        } else {
          let buffer: ArrayBuffer | null = prefetchedBuffer ?? await readSpreadsheetBuffer(filePath)
          prefetchedBuffer = null
          if (cancelled) {
            buffer = null
            return
          }
          try {
            loaded = sourceExtension === 'csv'
              ? csvBufferToSheets(buffer)
              : await xlsxBufferToSheets(buffer)
          } finally {
            buffer = null
          }
          // The parse await can span a file switch; discard a stale result so it
          // cannot overwrite the newly requested workbook / baseline / state.
          if (cancelled) return
          provisionalFingerprint = fingerprintExcelSheets(loaded)
          if (openStat.exists) {
            setCachedWorkbookSheets(filePath, openStat, loaded, provisionalFingerprint)
          }
        }
        sheetsRef.current = loaded
        lastContentSnapshotRef.current = loaded
        // Provisional baseline until Fortune expands the model after mount.
        baselineFingerprintRef.current = provisionalFingerprint
        setSheets(loaded)
      } catch (err) {
        console.error('[ExcelEditor] 加载错误:', err)
        if (!cancelled) setError(true)
      }
    }

    load()
    return () => {
      cancelled = true
      loadGenerationRef.current += 1
      sheetsRef.current = []
      lastContentSnapshotRef.current = null
      documentBridge.clear()
    }
  }, [cancelBaselineSettle, cancelPendingDirtyCheck, filePath, reloadToken])

  useEffect(() => {
    onRegisterSave(() => {
      const generation = loadGenerationRef.current
      const isCurrent = () => loadGenerationRef.current === generation
        && useEditorStore.getState().currentFile === filePath
      const save = saveChainRef.current.then(async () => {
        // A keyboard save can reach this callback while loading or after a
        // failed parse. Never serialize an empty or previous document then.
        if (!isCurrent() || !readyRef.current || !workbookRef.current) {
          throw new Error(t('excelEditor.cannotLoadGeneric'))
        }
        const decision = await checkSaveConflict({
          filePath: savePathRef.current,
          baseline: baselineStatRef.current,
          stat: (path) => desktopApi.files.stat(path),
          confirm: (message) => window.confirm(message),
          conflictMessage: t('appShell.externalSaveConflict'),
        })
        if (!isCurrent()) throw new Error(t('errors.cancelled'))
        if (decision === 'reload') {
          cancelPendingDirtyCheck()
          onSaveSuccess()
          setReloadToken((value) => value + 1)
          return
        }

        let target = savePathRef.current
        if (decision === 'save-as' || !desktopApi.files.getGrantId(target)) {
          const defaultName = target.split(/[/\\]/).pop() || 'workbook.xlsx'
          const selected = await desktopApi.files.selectSaveFile(defaultName)
          if (!selected || !isCurrent()) throw new Error(t('errors.cancelled'))
          target = selected.path
        }
        // Snapshot after confirmation. Edits to the same tab while serializing
        // or writing must remain dirty instead of being mistaken for saved.
        const snapshot = workbookRef.current?.getAllSheets()
        if (!snapshot?.length) throw new Error(t('excelEditor.cannotLoadGeneric'))
        const writtenFingerprint = fingerprintExcelSheets(snapshot)
        let buffer: ArrayBuffer | null = getExtension(target) === 'csv'
          ? sheetsToCsvBuffer(snapshot)
          : await sheetsToXlsxBuffer(snapshot)
        if (!isCurrent()) {
          buffer = null
          throw new Error(t('errors.cancelled'))
        }
        try {
          await saveFileBuffer(target, buffer)
        } finally {
          buffer = null
        }
        invalidateCachedWorkbookSheets(filePath)
        if (target !== filePath) invalidateCachedWorkbookSheets(target)
        if (!isCurrent()) throw new Error(t('errors.cancelled'))
        savePathRef.current = target
        try {
          const stat = await desktopApi.files.stat(target)
          if (!isCurrent()) throw new Error(t('errors.cancelled'))
          if (stat.exists) baselineStatRef.current = stat
        } catch (statError) {
          if (!isCurrent()) throw statError
          // A transient post-save stat failure must not reject a completed write.
        }
        baselineFingerprintRef.current = writtenFingerprint
        const latest = workbookRef.current?.getAllSheets()
        const changed = !latest
          || (!excelSheetsShareContentReferences(snapshot, latest)
            && fingerprintExcelSheets(latest) !== writtenFingerprint)
        cancelPendingDirtyCheck()
        dirtyReportedRef.current = changed
        if (changed) {
          onDirtyRef.current()
          return
        }
        onSaveSuccess()
        if (target !== filePath) setCurrentFile(target)
      })
      // Failure belongs to the individual caller and must not block the next save.
      saveChainRef.current = save.catch(() => undefined)
      return save
    })
    return () => onRegisterSave(null)
  }, [cancelPendingDirtyCheck, filePath, onRegisterSave, onSaveSuccess, reloadToken, setCurrentFile, t])

  useEffect(() => registerDocumentDirtyProbe(filePath, () => {
    if (dirtyReportedRef.current) return true
    if (suppressDirtyRef.current) return false
    const current = workbookRef.current?.getAllSheets()
    return Boolean(current?.length && fingerprintExcelSheets(current) !== baselineFingerprintRef.current)
  }), [filePath])

  useEffect(() => {
    const shell = shellRef.current
    if (!shell || !sheets) return
    // Live content preview while dragging column/row resize handles.
    if (localStorage.getItem('officeagentic-live-resize-disabled') === '1') return
    return attachExcelLiveResize(
      shell,
      () => workbookRef.current as FortuneWorkbookApiLike | null,
    )
    // fontLibraryReady gates the shell render: when fonts settle AFTER the
    // file parse, an effect keyed on sheets alone runs once against a null
    // shell and never re-attaches.
  }, [sheets, fontLibraryReady])

  useEffect(() => {
    const shell = shellRef.current
    if (!shell || !sheets || !fontLibraryReady) return
    return registerExcelRenderingShell(shell)
  }, [sheets, fontLibraryReady])

  useEffect(() => {
    const shell = shellRef.current
    if (!shell || !sheets || !fontLibraryReady) return
    return attachExcelToolbarPopupBoundary(shell)
  }, [sheets, fontLibraryReady])

  useExcelToolbarColors({
    shellRef, sheets, fontLibraryReady, workbookRef, activeCellColorSyncRef
  })

  useEffect(() => {
    const shell = shellRef.current
    if (!shell || !sheets) return
    if (localStorage.getItem('officeagentic-smooth-excel-scroll-disabled') === '1') return
    return attachExcelFrameScroll(shell)
  }, [sheets, fontLibraryReady])

  useExcelInputStyle({
    shellRef, sheets, fontLibraryReady, workbookRef, activeCellColorSyncRef
  })

  useExcelViewportLayout({
    shellRef, sheets, workbookRef, translationRef, fontLibraryReady, t
  })

  useExcelFontPickers({
    shellRef, fontLibraryReady, sheets, fontFaces, workbookRef, language, t
  })

  // Fortune Sheet �?onChange 引用变化时会重新触发 effect；必须保持回调稳定�?
  // Only mark dirty when workbook *content* diverges from the saved baseline �?
  // selection / click / layout onChange must not light the tab dirty dot.
  const handleChange = useCallback((data: Sheet[]) => {
    sheetsRef.current = data
    activeCellColorSyncRef.current()
    const contentReferencesUnchanged = excelSheetsShareContentReferences(
      lastContentSnapshotRef.current,
      data,
    )
    lastContentSnapshotRef.current = data
    if (suppressDirtyRef.current) return
    if (!contentReferencesUnchanged) {
      // Notify the AI document bridge of genuine user content edits so
      // concurrent agent writes detect revision conflicts on spreadsheets.
      documentBridge.markUserEdit()
    }
    if (dirtyReportedRef.current) return
    if (contentReferencesUnchanged && dirtyCheckTimerRef.current === null) return
    scheduleDirtyCheck()
  }, [scheduleDirtyCheck])

  const handleInitialOperations = useCallback((operations: Op[]) => {
    if (!suppressDirtyRef.current || dirtyReportedRef.current) return
    // Fortune uses noHistory for workbook hydration. Regular keyboard/paste/
    // toolbar transactions report real content patches, not selection alone.
    if (!operations.some(({ id, path, op }) =>
      (Boolean(id) && path.length > 0 && INITIAL_CONTENT_ROOT_PATHS.has(String(path[0])))
      || INITIAL_CONTENT_OPS.has(op),
    )) return

    documentBridge.markUserEdit()
    // The engine emits operations inside its state updater. Keep the close
    // probe authoritative immediately, but notify the shell after the updater
    // returns instead of updating a separate React component from render.
    dirtyReportedRef.current = true
    const generation = loadGenerationRef.current
    queueMicrotask(() => {
      if (loadGenerationRef.current === generation && dirtyReportedRef.current) onDirtyRef.current()
    })
  }, [])

  const handleWorkbookRef = useCallback((api: WorkbookInstance | null) => {
    workbookRef.current = api
    if (!api) {
      mountedWorkbookRef.current = false
      return
    }
    if (!mountedWorkbookRef.current) {
      mountedWorkbookRef.current = true
      documentBridge.setExcel(api, filePath)
    }
    if (readyRef.current) return
    readyRef.current = true
    // Wait for Fortune's post-mount normalization, then lock the clean baseline.
    // (Single rAF was too short �?click/selection still looked "dirty".)
    cancelBaselineSettle()
    const generation = loadGenerationRef.current
    baselineSettleTimerRef.current = window.setTimeout(() => {
      baselineSettleTimerRef.current = null
      // Fortune recreates its imperative handle each time its context updates.
      // Only a new document invalidates the pending baseline, not a render.
      if (loadGenerationRef.current !== generation || !workbookRef.current) return
      const snapshot = workbookRef.current?.getAllSheets?.() ?? sheetsRef.current
      sheetsRef.current = snapshot
      lastContentSnapshotRef.current = snapshot
      // Preserve the imported baseline if a real edit already arrived. The
      // dirty flag stays set until a successful save of the current snapshot.
      if (!dirtyReportedRef.current) baselineFingerprintRef.current = fingerprintExcelSheets(snapshot)
      suppressDirtyRef.current = false
      setWatchInitialEdits(false)
    }, 500)
    onReadyRef.current()
  }, [cancelBaselineSettle, filePath])

  /**
   * DPR 变化监听（窗口拖到不同缩放比的显示器）：
   * Fortune 在初始化时读取一�?devicePixelRatio，之后不会自动更新�?
   * 拖到 2K�?K 或反之显示器后，canvas backing store 的尺寸仍然按�?
   * DPR 计算，导�?CSS 尺寸 / 纹理尺寸不匹�?�?整屏发糊�?
   *
   * 修复：用 matchMedia 监听 DPR 变化，变化后�?
   *   1. �?Fortune sheetCtx.devicePixelRatio 同步为当前�?
   *   2. 触发 resize �?Fortune 重建 canvas（按�?DPR 重设 width/height�?
   *   3. snapCanvasCssSizeToBacking �?draw 时自动对�?CSS 尺寸
   *
   * �?effect �?workbook 挂载后启动（通过 handleWorkbookRef 手动调度）�?
   */
  const startDprWatcher = useCallback((): (() => void) | null => {
    if (typeof window.matchMedia !== 'function') return null
    let mql: MediaQueryList | null = null
    let disposed = false

    const updateDprAndRedraw = () => {
      if (disposed) return
      const api = workbookRef.current
      if (!api) {
        attach()
        return
      }
      try {
        // Never mutate Immer-frozen liveCtx directly; force a viewport resync
        // so Sheet updates draftCtx.devicePixelRatio and rebuilds the canvas.
        if (api.syncViewportSize) api.syncViewportSize(true)
        else window.dispatchEvent(new Event('resize'))
      } catch {
        /* 内部结构变化时安全兜底 */
      }
      attach()
    }

    const attach = () => {
      if (disposed) return
      if (mql) mql.removeEventListener('change', updateDprAndRedraw)
      mql = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
      mql.addEventListener('change', updateDprAndRedraw)
    }

    attach()
    return () => {
      disposed = true
      mql?.removeEventListener('change', updateDprAndRedraw)
    }
  }, [])

  // 启动 DPR 监听（组件卸载时清理）；必须放在所�?early return 之前
  useEffect(() => {
    const stop = startDprWatcher()
    return () => stop?.()
  }, [startDprWatcher])

  useEffect(() => {
    let pendingScrollFrame: number | null = null

    const cancelPendingScroll = () => {
      if (pendingScrollFrame === null) return
      window.cancelAnimationFrame(pendingScrollFrame)
      pendingScrollFrame = null
    }

    const unsubscribe = documentBridge.subscribeDocumentEvents((event: DocumentEvent) => {
      if (event.engine !== 'excel' || event.type !== 'operation-applied') return
      const workbook = workbookRef.current
      if (!workbook) return

      const position = event.position
      const range = event.range
      const parsedRef = typeof position?.ref === 'string' ? parseA1Ref(position.ref) : null
      const targetSheetName = position?.sheet ?? range?.start.sheet ?? parsedRef?.sheet
      const startRow = range?.start.row ?? position?.row ?? parsedRef?.row
      const startCol = range?.start.col ?? position?.col ?? parsedRef?.col
      const endRow = range?.end?.row ?? startRow
      const endCol = range?.end?.col ?? startCol
      if (targetSheetName === undefined && (startRow === undefined || startCol === undefined)) return

      try {
        const allSheets = workbook.getAllSheets?.() ?? []
        const targetSheet = targetSheetName
          ? (allSheets.find((s) => s.name === targetSheetName)
            ?? allSheets.find((s) => s.name?.toLowerCase() === targetSheetName.toLowerCase()))
          : (allSheets.find((s) => Number(s.status) === 1) ?? allSheets[0])

        let switchedSheet = false
        if (targetSheet?.id && Number(targetSheet.status) !== 1 && typeof workbook.activateSheet === 'function') {
          workbook.activateSheet({ id: targetSheet.id })
          switchedSheet = true
        }

        if (typeof startRow === 'number' && typeof startCol === 'number') {
          const r0 = Math.max(0, Math.min(startRow, endRow ?? startRow))
          const r1 = Math.max(r0, endRow ?? startRow)
          const c0 = Math.max(0, Math.min(startCol, endCol ?? startCol))
          const c1 = Math.max(c0, endCol ?? startCol)
          const sheetOpts = targetSheet?.id ? { id: targetSheet.id } : undefined
          if (typeof workbook.setSelection === 'function') {
            workbook.setSelection([{ row: [r0, r1], column: [c0, c1] }], sheetOpts)
          }
          if (typeof workbook.scroll === 'function') {
            const scrollOptions = {
              targetRow: Math.max(0, r0 - 2),
              targetColumn: Math.max(0, c0 - 1),
            }
            cancelPendingScroll()
            workbook.scroll(scrollOptions)
            if (switchedSheet) {
              pendingScrollFrame = window.requestAnimationFrame(() => {
                pendingScrollFrame = null
                try {
                  workbookRef.current?.scroll?.(scrollOptions)
                } catch {
                  /* Best-effort post-sheet-switch scroll must not throw. */
                }
              })
            }
          }
        }
      } catch {
        /* Best-effort Excel auto-locate must not disrupt documentBridge.execute. */
      }
    })

    return () => {
      cancelPendingScroll()
      unsubscribe()
    }
  }, [])

  // Preserve live unsaved edits across a workbookLanguage remount: Fortune's
  // initSheetData populates `data` from `celldata`, so live sheets must be
  // projected back to `celldata` with `data: undefined` before remounting.
  const workbookData = useMemo(() => {
    if (!sheets) return null
    if (!readyRef.current) return sheets
    const liveSheets = workbookRef.current?.getAllSheets?.() ?? sheetsRef.current
    if (!liveSheets?.length) return sheets
    return liveSheets.map((sheet) => {
      const rest: Sheet = { ...sheet, celldata: authoredCells(sheet) }
      delete rest.data
      const sel = rest.luckysheet_select_save
      const hasValidFocus = Array.isArray(sel)
        && sel.length > 0
        && sel.every((entry) => entry && entry.row_focus != null && entry.column_focus != null)
      if (!hasValidFocus) delete rest.luckysheet_select_save
      return rest
    })
  // Only re-snapshot when loaded sheets or workbookLanguage trigger a mount.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sheets, workbookLanguage])

  if (error) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-sm text-destructive">
        {t('excelEditor.cannotLoadGeneric')}
      </div>
    )
  }

  if (!workbookData) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
        <WaitingText text={t('excelEditor.loading')} />
      </div>
    )
  }

  return (
    <div
      ref={shellRef}
      // No permanent transform/will-change here: a persistently composited
      // layer is exempt from Chromium's device-pixel snapping, and at
      // fractional DPR (Windows 125%/134%/150%) the whole worksheet canvas
      // gets bilinearly resampled into soft, blurry text. Promotion is applied
      // only while panels animate (see fortune-sheet-theme.css).
      className="excel-editor-shell h-full min-h-0 w-full"
      data-manages-document-zoom
      data-testid="excel-editor-shell"
    >
      <Workbook
        key={`${filePath}:${reloadToken}:${workbookLanguage}`}
        ref={handleWorkbookRef}
        data={workbookData}
        onChange={handleChange}
        onOp={watchInitialEdits ? handleInitialOperations : undefined}
        lang={workbookLanguage}
        defaultFontSize={DEFAULT_SPREADSHEET_FONT_SIZE}
      />
    </div>
  )
}
