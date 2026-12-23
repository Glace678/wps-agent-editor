import { desktopApi } from '@/platform'
import { useCallback, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import '../../../node_modules/@fortune-sheet/react/dist/index.css'
import '../fortune-sheet-theme.css'
import { Workbook } from '@fortune-sheet/react'
import type { WorkbookInstance } from '@fortune-sheet/react'
import type { Op, Sheet } from '@fortune-sheet/core'
import { useTranslation } from '@/lib/i18n/runtime'
import { WaitingText } from '@/components/ui/animated-ellipsis'
import { registerDocumentDirtyProbe, useEditorStore } from '@/stores/editor.store'
import { documentBridge } from '../agent/document-bridge'
import { getExtension, readSpreadsheetBuffer, saveFileBuffer } from '../utils/file-io'
import { checkSaveConflict, type FileBaselineStat } from '../utils/save-conflict'
import { configureFortuneRendering, getFortuneLiveContext } from '../utils/fortune-rendering'
import {
  excelSheetsShareContentReferences,
  fingerprintExcelSheets,
} from '../utils/excel-dirty'
import {
  DEFAULT_SPREADSHEET_FONT_SIZE,
  csvBufferToSheets,
  sheetsToCsvBuffer,
  sheetsToXlsxBuffer,
  xlsxBufferToSheets,
} from '../utils/xlsx-convert'
import {
  createFallbackSystemFontFaces,
  loadSystemFontFaces,
  normalizeSystemFontFamilyName,
  type SystemFontFace,
} from '../utils/system-fonts'
import { buildFontSearchTerms, normalizeFontSearchText } from '../utils/font-search'
import { decorateExcelToolbarShortcuts } from '../utils/excel-toolbar-shortcuts'
import { attachExcelLiveResize, type FortuneWorkbookApiLike } from '../utils/excel-live-resize'
import { attachExcelFrameScroll } from '../utils/excel-frame-scroll'
import { attachExcelToolbarPopupBoundary } from '../utils/excel-toolbar-popup-boundary'
import { mountExcelCircularColorPicker } from '../components/ExcelCircularColorPicker'
import { EXCEL_FONT_SIZE_LABEL_RE } from '../utils/excel-picker-labels'
import {
  EXCEL_FONT_SIZE_MAX,
  EXCEL_FONT_SIZE_MIN,
  getExcelPickerCopyForPicker,
} from '../utils/excel-picker-copy'
import { getExcelToolbarPickerKindForPicker } from '../utils/excel-picker-kind'
import {
  collectSystemFontDisplayNames,
  fitExcelToolbarPickerWidth,
  orderExcelFontPickerOptions,
} from '../utils/excel-picker-width'
import {
  applyExcelFontColorToSelection,
  excelSelectionUsesFontColor,
  getActiveExcelFontColorTarget,
  getExcelCellFromSheet,
  getExcelFontColorCombo,
  getExcelFontColorCommand,
  isExcelBgColorCombo,
  isExcelColorCombo,
  isExcelFontColorCombo,
  isExcelFontColorPickerTrigger,
  isExcelInlineStringCell,
  resolveExcelCellEditorColors,
  scheduleExcelCanvasRefresh,
  type ExcelFontColorTarget,
} from '../utils/excel-color'
import {
  applyExcelFontColorToEditorTextSelection,
  captureExcelCellEditorTextRange,
  getActiveExcelCellEditor,
  restoreExcelCellEditorTextRange,
  syncExcelCellEditorFontColor,
  syncExcelCellEditorLayout,
  type ExcelCellEditorTextSelection,
} from '../utils/excel-cell-editor'
import {
  registerDocumentZoomOverride,
  type DocumentZoomCommand,
} from '@/components/layout/modules/DocumentZoom'

configureFortuneRendering()

interface ExcelEditorProps {
  filePath: string
  onReady: () => void
  onDirty: () => void
  onSaveSuccess: () => void
  onRegisterSave: (fn: (() => Promise<void>) | null) => void
}

import {
  CHINESE_FONT_SIZES,
  EXCEL_NUMERIC_FONT_SIZES,
  parseChineseOrNumericFontSize,
} from '../utils/chinese-font-sizes'

const DIRTY_CHECK_SETTLE_MS = 120

function normalizeExcelPickerSearchText(value: string) {
  return normalizeFontSearchText(value)
}

function parseExcelFontSizeForPicker(value: string): number | null {
  return parseChineseOrNumericFontSize(value, EXCEL_FONT_SIZE_MIN, EXCEL_FONT_SIZE_MAX)
}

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
  const [fontLibraryReady, setFontLibraryReady] = useState(false)
  const [fontFaces, setFontFaces] = useState<SystemFontFace[]>([])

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
    const fallbackFonts = createFallbackSystemFontFaces(language)

    // Word and Notepad already use this shared, cached system-font provider.
    // Configure Fortune before mounting its toolbar so Excel receives the
    // exact same family inventory rather than its built-in short list.
    setFontLibraryReady(false)
    setFontFaces(fallbackFonts)
    configureFortuneRendering(fallbackFonts)
    void loadSystemFontFaces(language)
      .then((fontFaces) => {
        if (cancelled) return
        configureFortuneRendering(fontFaces)
        setFontFaces(fontFaces)
        setFontLibraryReady(true)
      })
      .catch(() => {
        if (cancelled) return
        configureFortuneRendering(fallbackFonts)
        setFontFaces(fallbackFonts)
        setFontLibraryReady(true)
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
        // Baseline stat before edits (F5 external-change detection).
        const openStat = await desktopApi.files.stat(filePath)
        const buffer = await readSpreadsheetBuffer(filePath)
        if (cancelled) return
        if (openStat.exists) baselineStatRef.current = openStat
        const loaded = sourceExtension === 'csv'
          ? csvBufferToSheets(buffer)
          : await xlsxBufferToSheets(buffer)
        // The parse await can span a file switch; discard a stale result so it
        // cannot overwrite the newly requested workbook / baseline / state.
        if (cancelled) return
        sheetsRef.current = loaded
        lastContentSnapshotRef.current = loaded
        // Provisional baseline until Fortune expands the model after mount.
        baselineFingerprintRef.current = fingerprintExcelSheets(loaded)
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
          filePath,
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
        const buffer = getExtension(target) === 'csv'
          ? sheetsToCsvBuffer(snapshot)
          : await sheetsToXlsxBuffer(snapshot)
        if (!isCurrent()) throw new Error(t('errors.cancelled'))
        await saveFileBuffer(target, buffer)
        if (!isCurrent()) throw new Error(t('errors.cancelled'))
        savePathRef.current = target
        if (target === filePath) {
          const stat = await desktopApi.files.stat(target)
          if (!isCurrent()) throw new Error(t('errors.cancelled'))
          baselineStatRef.current = stat
        }
        baselineFingerprintRef.current = writtenFingerprint
        const latest = workbookRef.current?.getAllSheets()
        const changed = !latest || fingerprintExcelSheets(latest) !== writtenFingerprint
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
    return attachExcelToolbarPopupBoundary(shell)
  }, [sheets, fontLibraryReady])

  useEffect(() => {
    const shell = shellRef.current
    if (!shell || !sheets || !fontLibraryReady) return

    type PendingFontColorCommand = {
      color: string | undefined
      target: ExcelFontColorTarget
    }

    let fallbackSnapshot: boolean | null = null
    let richTextRangeSnapshot: ExcelCellEditorTextSelection | null = null
    let triggerSawMouseDown = false
    let pendingCommand: PendingFontColorCommand | null = null
    let pendingResetAfterEdit: PendingFontColorCommand | null = null
    const pendingTimers = new Set<number>()

    const captureCommand = (color: string | undefined): PendingFontColorCommand | null => {
      const api = workbookRef.current
      if (!api) return null
      const target = getActiveExcelFontColorTarget(api)
      return target ? { color, target } : null
    }

    const scheduleFallback = (
      command: PendingFontColorCommand,
      correctingEditorCommit = false,
    ) => {
      const timer = window.setTimeout(() => {
        pendingTimers.delete(timer)
        const api = workbookRef.current
        if (!api) return

        // Let Fortune handle a genuine rich-text selection first. Its collapsed-
        // caret branch is a no-op, so only write the whole cell when nothing changed.
        if (!excelSelectionUsesFontColor(api, command.target, command.color)) {
          applyExcelFontColorToSelection(api, command.target, command.color)
          scheduleExcelCanvasRefresh()
        }
        const editorStillActive = syncExcelCellEditorFontColor(
          shell,
          api,
          command.target,
          command.color,
        )
        if (command.color === undefined && editorStillActive && !correctingEditorCommit) {
          pendingResetAfterEdit = command
        } else if (command.color !== undefined || correctingEditorCommit) {
          pendingResetAfterEdit = null
        }
        activeCellColorSyncRef.current()
      }, 0)
      pendingTimers.add(timer)
    }

    const scheduleRichTextCorrection = (
      snapshot: ExcelCellEditorTextSelection,
      color: string | undefined,
    ) => {
      const timer = window.setTimeout(() => {
        pendingTimers.delete(timer)
        applyExcelFontColorToEditorTextSelection(shell, snapshot, color)
      }, 0)
      pendingTimers.add(timer)
    }

    const handleFontColorPointer = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return

      const command = getExcelFontColorCommand(target)
      if (command) {
        if (fallbackSnapshot === null) {
          richTextRangeSnapshot = captureExcelCellEditorTextRange(shell)
          fallbackSnapshot = richTextRangeSnapshot === null
        }
        if (richTextRangeSnapshot) {
          restoreExcelCellEditorTextRange(shell, richTextRangeSnapshot)
        }
        if (fallbackSnapshot && !pendingCommand) {
          pendingCommand = captureCommand(command.color)
        }

        if (event.type === 'click') {
          const commandToApply = pendingCommand
          const richTextSelectionToApply = richTextRangeSnapshot
          pendingCommand = null
          fallbackSnapshot = null
          richTextRangeSnapshot = null
          triggerSawMouseDown = false
          if (richTextSelectionToApply) {
            scheduleRichTextCorrection(richTextSelectionToApply, command.color)
          }
          if (commandToApply) scheduleFallback(commandToApply)
        }
        return
      }

      if (isExcelFontColorPickerTrigger(target)) {
        if (event.type === 'mousedown') {
          // Capture before the toolbar takes focus and collapses a rich-text selection.
          richTextRangeSnapshot = captureExcelCellEditorTextRange(shell)
          fallbackSnapshot = richTextRangeSnapshot === null
          triggerSawMouseDown = true
        } else if (!triggerSawMouseDown) {
          // Keyboard activation and programmatic clicks do not emit mousedown.
          richTextRangeSnapshot = captureExcelCellEditorTextRange(shell)
          fallbackSnapshot = richTextRangeSnapshot === null
        }
        if (event.type === 'click') triggerSawMouseDown = false
        return
      }

      if (getExcelFontColorCombo(target)
        && target.closest('.fortune-toolbar-combo-popup')) return

      if (event.type === 'mousedown') {
        fallbackSnapshot = null
        richTextRangeSnapshot = null
        triggerSawMouseDown = false
        pendingCommand = null
      }
    }

    const handleEditorFocusOut = (event: FocusEvent) => {
      const target = event.target
      if (!(target instanceof Element)
        || !target.matches('.luckysheet-input-box .luckysheet-cell-input')) return
      const resetCommand = pendingResetAfterEdit
      if (!resetCommand) return
      pendingResetAfterEdit = null
      scheduleFallback(resetCommand, true)
    }

    let editorWasActive = getActiveExcelCellEditor(shell) !== null
    // The probe reads getComputedStyle, so running it on every Fortune mutation
    // forces a style recalculation per DOM change while typing or scrolling.
    // Coalesce into one probe per frame; the active/inactive transition is only
    // needed within a frame of it happening.
    let editorStateFrame: number | null = null
    const probeEditorState = () => {
      editorStateFrame = null
      const editorIsActive = getActiveExcelCellEditor(shell) !== null
      if (editorWasActive && !editorIsActive && pendingResetAfterEdit) {
        const resetCommand = pendingResetAfterEdit
        pendingResetAfterEdit = null
        scheduleFallback(resetCommand, true)
      }
      editorWasActive = editorIsActive
    }
    const scheduleEditorStateProbe = () => {
      if (editorStateFrame !== null) return
      editorStateFrame = requestAnimationFrame(probeEditorState)
    }
    const editorStateObserver = new MutationObserver(scheduleEditorStateProbe)
    editorStateObserver.observe(shell, {
      attributes: true,
      attributeFilter: ['style'],
      childList: true,
      subtree: true,
    })

    shell.addEventListener('mousedown', handleFontColorPointer, true)
    shell.addEventListener('click', handleFontColorPointer, true)
    shell.addEventListener('focusout', handleEditorFocusOut, true)

    return () => {
      shell.removeEventListener('mousedown', handleFontColorPointer, true)
      shell.removeEventListener('click', handleFontColorPointer, true)
      shell.removeEventListener('focusout', handleEditorFocusOut, true)
      editorStateObserver.disconnect()
      if (editorStateFrame !== null) cancelAnimationFrame(editorStateFrame)
      for (const timer of pendingTimers) window.clearTimeout(timer)
      pendingTimers.clear()
    }
  }, [sheets, fontLibraryReady])

  useEffect(() => {
    const shell = shellRef.current
    if (!shell || !sheets) return
    if (localStorage.getItem('officeagentic-smooth-excel-scroll-disabled') === '1') return
    return attachExcelFrameScroll(shell)
  }, [sheets, fontLibraryReady])

  useEffect(() => {
    const shell = shellRef.current
    if (!shell || !sheets || !fontLibraryReady) return

    let syncFrame: number | null = null
    let isSyncingEditor = false
    let observedInputBox: HTMLElement | null = null
    const syncActiveCellColors = () => {
      syncFrame = null
      if (isSyncingEditor) return
      const editor = shell.querySelector<HTMLElement>('.luckysheet-input-box-inner')
      const input = editor?.querySelector<HTMLElement>('.luckysheet-cell-input')
      const inputBox = editor?.closest<HTMLElement>('.luckysheet-input-box') ?? null
      if (inputBox && inputBox !== observedInputBox) {
        observedInputBox = inputBox
        inputBoxStyleObserver.disconnect()
        inputBoxStyleObserver.observe(inputBox, {
          attributes: true,
          attributeFilter: ['style'],
          subtree: true,
        })
      }
      const api = workbookRef.current
      const selection = api?.getSelection?.()?.[0] as
        | { row?: number[]; column?: number[]; row_focus?: number; column_focus?: number }
        | undefined
      const row = selection?.row_focus ?? selection?.row?.[0]
      const column = selection?.column_focus ?? selection?.column?.[0]
      if (!editor || !api || row === undefined || column === undefined) return

      isSyncingEditor = true
      try {
        const cell = getExcelCellFromSheet(api, row, column)
        syncExcelCellEditorLayout(shell, cell, DEFAULT_SPREADSHEET_FONT_SIZE)
        const colors = resolveExcelCellEditorColors(
          cell,
          document.documentElement.classList.contains('dark'),
        )
        const editableElements = [editor, input].filter(
          (element): element is HTMLElement => Boolean(element),
        )
        for (const element of editableElements) {
          if (element.style.backgroundColor !== colors.background) {
            element.style.backgroundColor = colors.background
          }
          if (element.style.color !== colors.foreground) element.style.color = colors.foreground
          element.dataset.excelCellBackground = colors.background
          element.dataset.excelCellForeground = colors.foreground
        }

        if (!getActiveExcelCellEditor(shell) && !isExcelInlineStringCell(cell)) {
          input?.querySelectorAll<HTMLElement>('span').forEach((span) => {
            if (span.classList.contains('fortune-formula-functionrange-cell')
              || span.classList.contains('luckysheet-formula-text-color')) return
            span.style.color = colors.foreground
          })
        }
      } finally {
        isSyncingEditor = false
      }
    }

    const scheduleActiveCellColorSync = () => {
      if (syncFrame !== null) cancelAnimationFrame(syncFrame)
      syncFrame = requestAnimationFrame(syncActiveCellColors)
    }
    activeCellColorSyncRef.current = scheduleActiveCellColorSync

    const inputBoxStyleObserver = new MutationObserver(() => {
      if (!isSyncingEditor) syncActiveCellColors()
    })
    const editorObserver = new MutationObserver(scheduleActiveCellColorSync)
    editorObserver.observe(shell, { childList: true, subtree: true })
    const editorThemeObserver = new MutationObserver(scheduleActiveCellColorSync)
    editorThemeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    })
    shell.addEventListener('mousedown', scheduleActiveCellColorSync, true)
    shell.addEventListener('dblclick', scheduleActiveCellColorSync, true)
    shell.addEventListener('keydown', scheduleActiveCellColorSync, true)
    shell.addEventListener('click', scheduleActiveCellColorSync, true)
    scheduleActiveCellColorSync()

    return () => {
      activeCellColorSyncRef.current = () => {}
      inputBoxStyleObserver.disconnect()
      editorObserver.disconnect()
      editorThemeObserver.disconnect()
      shell.removeEventListener('mousedown', scheduleActiveCellColorSync, true)
      shell.removeEventListener('dblclick', scheduleActiveCellColorSync, true)
      shell.removeEventListener('keydown', scheduleActiveCellColorSync, true)
      shell.removeEventListener('click', scheduleActiveCellColorSync, true)
      if (syncFrame !== null) cancelAnimationFrame(syncFrame)
    }
  }, [sheets, fontLibraryReady])

  useEffect(() => {
    const shell = shellRef.current
    if (!shell || !sheets) return

    // Fortune Sheet only observes window.resize. Forward container resizes
    // (sidebar drag AND sidebar collapse/expand animations) synchronously in
    // the same rendering frame via `flushSync` + `syncViewportSize` (which
    // skips full row/col data recalculation and paints in useLayoutEffect
    // before the browser paints). This eliminates both collapse black voids
    // and expand/collapse settle lag.
    let pendingForceRedraw = false
    let viewportResizeFrame: number | null = null
    let toolbarResizeFrame: number | null = null
    let toolbar: HTMLElement | null = null
    let lastToolbarWidth: number | null = null

    const syncViewportNow = (forceRedraw = false) => {
      const shouldForce = forceRedraw || pendingForceRedraw
      pendingForceRedraw = false
      const api = workbookRef.current
      if (api?.syncViewportSize) {
        api.syncViewportSize(shouldForce)
      } else {
        window.dispatchEvent(new Event('resize'))
      }
    }

    const resizeToolbar = () => {
      // Workbook's first render has no sheet/toolbar yet. Discover and observe
      // it once after its data-initialization effect rather than re-observing
      // every frame (which queues recursive ResizeObserver loop errors).
      if (!toolbar || !toolbar.isConnected) {
        const found = shell.querySelector<HTMLElement>('.fortune-toolbar')
        if (!found) return
        toolbar = found
        toolbarMountObserver.disconnect()
        toolbarResizeObserver.disconnect()
        toolbarResizeObserver.observe(toolbar)
      }
      const width = toolbar.clientWidth
      if (width === lastToolbarWidth) return
      lastToolbarWidth = width
      workbookRef.current?.setToolbarWidth?.(width)
    }
    const scheduleToolbarResize = () => {
      if (toolbarResizeFrame !== null) return
      toolbarResizeFrame = requestAnimationFrame(() => {
        toolbarResizeFrame = null
        resizeToolbar()
      })
    }
    const scheduleViewportSync = () => {
      if (viewportResizeFrame !== null) return
      viewportResizeFrame = requestAnimationFrame(() => {
        viewportResizeFrame = null
        syncViewportNow(false)
      })
    }
    const toolbarResizeObserver = new ResizeObserver(() => {
      flushSync(resizeToolbar)
    })
    const toolbarMountObserver = new MutationObserver(scheduleToolbarResize)
    toolbarMountObserver.observe(shell, { childList: true, subtree: true })
    const handlePanelActivity = () => {
      scheduleToolbarResize()
      scheduleViewportSync()
    }
    const panelActivityObserver = new MutationObserver(handlePanelActivity)
    const panelLayout = shell.closest('[data-panel="document-editor"]')?.parentElement
      ?? shell.parentElement
    if (panelLayout) {
      panelActivityObserver.observe(panelLayout, {
        attributes: true,
        attributeFilter: ['data-panel-resizing', 'data-animating'],
        subtree: true,
      })
    }
    scheduleToolbarResize()

    const handleContainerResize = () => {
      if (viewportResizeFrame !== null) {
        cancelAnimationFrame(viewportResizeFrame)
        viewportResizeFrame = null
      }
      if (toolbarResizeFrame !== null) {
        cancelAnimationFrame(toolbarResizeFrame)
        toolbarResizeFrame = null
      }
      // ResizeObserver fires before browser paint. Batching toolbar + viewport
      // updates in one flushSync commits React and runs Sheet's useLayoutEffect
      // canvas draw synchronously before paint — 0-frame lag on sidebar toggle
      // and drag alike.
      flushSync(() => {
        resizeToolbar()
        syncViewportNow(false)
      })
    }
    const handleThemeChange = () => {
      pendingForceRedraw = true
      scheduleToolbarResize()
      scheduleViewportSync()
    }

    const resizeObserver = new ResizeObserver(handleContainerResize)
    resizeObserver.observe(shell)
    const themeObserver = new MutationObserver(handleThemeChange)
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    })
    scheduleViewportSync()

    const getZoomStepButtons = () => shell.querySelectorAll<HTMLElement>(
      '.fortune-zoom-container > .fortune-zoom-button[role="button"]',
    )

    const handleNativeZoomWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.deltaY === 0) return

      const buttons = getZoomStepButtons()
      const button = event.deltaY < 0
        ? buttons.item(buttons.length - 1)
        : buttons.item(0)
      if (!button) return

      event.preventDefault()
      event.stopPropagation()
      button.click()
    }

    // 菜单缩放桥：in/out 点原生步进按钮；reset 打开比例预设菜单选 100%。
    const triggerFortuneZoom = (command: DocumentZoomCommand) => {
      if (command === 'zoomIn' || command === 'zoomOut') {
        const buttons = getZoomStepButtons()
        const button = command === 'zoomIn'
          ? buttons.item(buttons.length - 1)
          : buttons.item(0)
        button?.click()
        return
      }
      const ratioCurrent = shell.querySelector<HTMLElement>('.fortune-zoom-ratio-current')
      if (!ratioCurrent) return
      ratioCurrent.click()
      const items = shell.querySelectorAll<HTMLElement>('.fortune-zoom-ratio-item')
      const resetItem = Array.from(items).find((item) => item.textContent?.trim() === '100%')
      if (resetItem) resetItem.click()
    }
    const disposeZoomBridge = registerDocumentZoomOverride({
      zoomIn: () => triggerFortuneZoom('zoomIn'),
      zoomOut: () => triggerFortuneZoom('zoomOut'),
      zoomReset: () => triggerFortuneZoom('zoomReset'),
    })

    const focusWorksheet = () => {
      requestAnimationFrame(() => {
        shell.querySelector<HTMLElement>('.fortune-sheet-overlay')?.focus({ preventScroll: true })
      })
    }

    let screenshotReturnFocus: HTMLElement | null = null

    const restoreScreenshotFocus = () => {
      requestAnimationFrame(() => {
        if (screenshotReturnFocus?.isConnected) {
          screenshotReturnFocus.focus({ preventScroll: true })
          screenshotReturnFocus = null
          return
        }
        shell.querySelector<HTMLElement>('.fortune-sheet-overlay')?.focus({ preventScroll: true })
      })
    }

    const decorateCloseControl = (control: HTMLElement, label: string) => {
      control.dataset.fortuneCloseControl = 'true'
      control.setAttribute('role', 'button')
      control.setAttribute('aria-label', label)
      control.setAttribute('title', `${label} (Esc)`)
      control.tabIndex = 0
    }

    const updateScreenshotClipboardStatus = (
      dialog: HTMLElement,
      status: 'copying' | 'copied' | 'error',
      message: string,
    ) => {
      let statusNode = dialog.querySelector<HTMLElement>('.excel-screenshot-clipboard-status')
      if (!statusNode) {
        statusNode = document.createElement('div')
        statusNode.className = 'excel-screenshot-clipboard-status'
        statusNode.setAttribute('role', 'status')
        statusNode.setAttribute('aria-live', 'polite')
        statusNode.setAttribute('aria-atomic', 'true')
        dialog.querySelector('.fortune-modal-dialog-header')
          ?.insertAdjacentElement('afterend', statusNode)
      }
      if (statusNode.dataset.status !== status) statusNode.dataset.status = status
      if (statusNode.textContent !== message) statusNode.textContent = message
    }
    const copyScreenshotToClipboard = async (
      dialog: HTMLElement,
      previewImage: HTMLImageElement,
    ) => {
      if (previewImage.dataset.fortuneClipboardState) return
      previewImage.dataset.fortuneClipboardState = 'copying'
      dialog.dataset.fortuneClipboardStatus = 'copying'
      updateScreenshotClipboardStatus(
        dialog,
        'copying',
        translationRef.current('excelEditor.copyingScreenshot'),
      )

      try {
        const result = await desktopApi.documents.copyImageToClipboard(previewImage.src)
        if (!dialog.isConnected) return
        previewImage.dataset.fortuneClipboardState = 'copied'
        dialog.dataset.fortuneClipboardStatus = 'copied'
        dialog.dataset.clipboardImageWidth = String(result.width)
        dialog.dataset.clipboardImageHeight = String(result.height)
        updateScreenshotClipboardStatus(
          dialog,
          'copied',
          translationRef.current('excelEditor.screenshotCopied'),
        )
      } catch (error) {
        console.error('[ExcelEditor] 复制截图到剪贴板失败:', error)
        if (!dialog.isConnected) return
        previewImage.dataset.fortuneClipboardState = 'error'
        dialog.dataset.fortuneClipboardStatus = 'error'
        updateScreenshotClipboardStatus(
          dialog,
          'error',
          translationRef.current('excelEditor.screenshotCopyFailed'),
        )
      }
    }

    const decorateFortuneDialogs = () => {
      const translate = translationRef.current
      const searchDialog = shell.querySelector<HTMLElement>('#fortune-search-replace')
      if (searchDialog) {
        searchDialog.setAttribute('role', 'dialog')
        searchDialog.setAttribute('aria-label', translate('excelEditor.findReplace'))
        searchDialog.setAttribute('aria-modal', 'false')

        const searchClose = searchDialog.querySelector<HTMLElement>(
          '.icon-close.fortune-modal-dialog-icon-close',
        )
        if (searchClose) {
          decorateCloseControl(searchClose, translate('excelEditor.closeFindReplace'))
        }

        const searchCloseButton = searchDialog.querySelector<HTMLElement>('.close-button')
        if (searchCloseButton) {
          decorateCloseControl(searchCloseButton, translate('excelEditor.closeFindReplace'))
        }
      }

      shell.querySelectorAll<HTMLElement>('.fortune-modal-container .fortune-dialog').forEach((dialog) => {
        const previewImage = dialog.querySelector<HTMLImageElement>(
          '.fortune-dialog-box-content img',
        )
        const isScreenshotPreview = previewImage?.src.startsWith('data:image/png;base64,') ?? false
        const searchFormula = dialog.querySelector<HTMLElement>('#luckysheet-search-formula')
        const isSearchFormula = !isScreenshotPreview && !!searchFormula
        const header = dialog.querySelector<HTMLElement>('.fortune-modal-dialog-header')

        if (isScreenshotPreview) {
          dialog.dataset.fortuneDialogKind = 'screenshot-preview'
          dialog.setAttribute('role', 'dialog')
          dialog.setAttribute('aria-modal', 'true')
          dialog.setAttribute('aria-label', translate('excelEditor.screenshotPreview'))
          if (header) {
            header.dataset.excelDialogTitle = translate('excelEditor.screenshotPreview')
          }

          if (previewImage) {
            const clipboardState = previewImage.dataset.fortuneClipboardState
            if (!clipboardState) {
              void copyScreenshotToClipboard(dialog, previewImage)
            } else if (clipboardState === 'copying') {
              updateScreenshotClipboardStatus(
                dialog,
                'copying',
                translate('excelEditor.copyingScreenshot'),
              )
            } else if (clipboardState === 'copied') {
              updateScreenshotClipboardStatus(
                dialog,
                'copied',
                translate('excelEditor.screenshotCopied'),
              )
            } else if (clipboardState === 'error') {
              updateScreenshotClipboardStatus(
                dialog,
                'error',
                translate('excelEditor.screenshotCopyFailed'),
              )
            }
          }
        } else if (isSearchFormula) {
          dialog.dataset.fortuneDialogKind = 'search-formula'
          dialog.setAttribute('role', 'dialog')
          dialog.setAttribute('aria-modal', 'false')
          dialog.setAttribute('aria-label', translate('excelEditor.insertFunction'))
          if (header) {
            header.dataset.excelDialogTitle = translate('excelEditor.insertFunction')
          }
        } else {
          dialog.dataset.fortuneDialogKind = 'modal'
          dialog.setAttribute('role', 'dialog')
          dialog.setAttribute('aria-modal', 'false')
          dialog.setAttribute('aria-label', translate('excelEditor.excelDialog'))
        }

        const closeControl = dialog.querySelector<HTMLElement>('.fortune-modal-dialog-icon-close')
        if (closeControl) {
          const isNewScreenshotPreview = isScreenshotPreview
            && closeControl.dataset.fortuneCloseControl !== 'true'
          decorateCloseControl(
            closeControl,
            isScreenshotPreview
              ? translate('excelEditor.closeScreenshotPreview')
              : translate('excelEditor.closeDialog'),
          )
          if (isNewScreenshotPreview) {
            screenshotReturnFocus = document.activeElement instanceof HTMLElement
              && shell.contains(document.activeElement)
              ? document.activeElement
              : null
            closeControl.focus({ preventScroll: true })
          }
        }
      })
    }

    const findTopmostCloseControl = () => {
      const modalClose = shell.querySelector<HTMLElement>(
        '.fortune-modal-container .fortune-modal-dialog-icon-close',
      )
      if (modalClose) return modalClose
      return shell.querySelector<HTMLElement>(
        '#fortune-search-replace .icon-close, #fortune-search-replace .close-button',
      )
    }

    const handleDialogKeyDown = (event: KeyboardEvent) => {
      const target = event.target
      const screenshotClose = shell.querySelector<HTMLElement>(
        '[data-fortune-dialog-kind=screenshot-preview] .fortune-modal-dialog-icon-close',
      )
      if (event.key === 'Tab' && screenshotClose) {
        event.preventDefault()
        event.stopPropagation()
        screenshotClose.focus({ preventScroll: true })
        return
      }

      if (
        target instanceof HTMLElement
        && target.dataset.fortuneCloseControl === 'true'
        && (event.key === 'Enter' || event.key === ' ')
      ) {
        event.preventDefault()
        event.stopPropagation()
        target.click()
        return
      }

      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
      const closeControl = findTopmostCloseControl()
      if (!closeControl) return

      event.preventDefault()
      event.stopPropagation()
      closeControl.click()
    }

    const handleDialogClick = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return

      const clickedClose = target.closest<HTMLElement>('[data-fortune-close-control=true]')
      if (clickedClose && shell.contains(clickedClose)) {
        const isScreenshotPreview = clickedClose.closest<HTMLElement>('.fortune-dialog')
          ?.dataset.fortuneDialogKind === 'screenshot-preview'
        if (isScreenshotPreview) restoreScreenshotFocus()
        else focusWorksheet()
        return
      }

      if (!(target instanceof HTMLElement) || !target.matches('.fortune-modal-container')) return

      const dialog = target.querySelector<HTMLElement>('.fortune-dialog')
      if (dialog?.dataset.fortuneDialogKind !== 'screenshot-preview') return

      const closeControl = dialog.querySelector<HTMLElement>('.fortune-modal-dialog-icon-close')
      if (!closeControl) return
      closeControl.click()
    }

    // Dialogs are rare, but this observer also sees every sheet mutation. Run
    // the decoration at most once per frame instead of once per record.
    let dialogFrame: number | null = null
    const scheduleDialogDecoration = () => {
      if (dialogFrame !== null) return
      dialogFrame = requestAnimationFrame(() => {
        dialogFrame = null
        decorateFortuneDialogs()
      })
    }
    const dialogObserver = new MutationObserver(scheduleDialogDecoration)
    dialogObserver.observe(shell, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src'],
    })
    decorateFortuneDialogs()

    // Hover box under toolbar icons: 「撤销 (Ctrl+Z)�?�?name + shortcut in parentheses.
    // Re-run after Fortune/React remounts toolbar items (undo enable/disable, overflow, etc.).
    let toolbarShortcutTimer: number | null = null
    const scheduleToolbarShortcutDecoration = () => {
      if (toolbarShortcutTimer !== null) return
      toolbarShortcutTimer = window.setTimeout(() => {
        toolbarShortcutTimer = null
        decorateExcelToolbarShortcuts(shell)
      }, 0)
    }
    const toolbarShortcutObserver = new MutationObserver(scheduleToolbarShortcutDecoration)
    toolbarShortcutObserver.observe(shell, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-tips', 'aria-label', 'class'],
    })
    decorateExcelToolbarShortcuts(shell)
    // Fortune paints the toolbar one frame later after Workbook mount.
    let toolbarShortcutRaf: number | null = null
    let toolbarShortcutLateA: number | null = null
    let toolbarShortcutLateB: number | null = null
    toolbarShortcutRaf = requestAnimationFrame(() => {
      toolbarShortcutRaf = null
      decorateExcelToolbarShortcuts(shell)
      toolbarShortcutLateA = window.setTimeout(() => {
        toolbarShortcutLateA = null
        decorateExcelToolbarShortcuts(shell)
      }, 50)
      toolbarShortcutLateB = window.setTimeout(() => {
        toolbarShortcutLateB = null
        decorateExcelToolbarShortcuts(shell)
      }, 200)
    })

    shell.addEventListener('wheel', handleNativeZoomWheel, {
      capture: true,
      passive: false,
    })
    shell.addEventListener('keydown', handleDialogKeyDown, true)
    shell.addEventListener('click', handleDialogClick, true)

    return () => {
      resizeObserver.disconnect()
      themeObserver.disconnect()
      toolbarResizeObserver.disconnect()
      toolbarMountObserver.disconnect()
      panelActivityObserver.disconnect()
      if (toolbarResizeFrame !== null) cancelAnimationFrame(toolbarResizeFrame)
      dialogObserver.disconnect()
      if (dialogFrame !== null) cancelAnimationFrame(dialogFrame)
      toolbarShortcutObserver.disconnect()
      if (toolbarShortcutTimer !== null) window.clearTimeout(toolbarShortcutTimer)
      if (toolbarShortcutRaf !== null) cancelAnimationFrame(toolbarShortcutRaf)
      if (toolbarShortcutLateA !== null) window.clearTimeout(toolbarShortcutLateA)
      if (toolbarShortcutLateB !== null) window.clearTimeout(toolbarShortcutLateB)
      shell.removeEventListener('wheel', handleNativeZoomWheel, true)
      shell.removeEventListener('keydown', handleDialogKeyDown, true)
      shell.removeEventListener('click', handleDialogClick, true)
      if (viewportResizeFrame !== null) cancelAnimationFrame(viewportResizeFrame)
      disposeZoomBridge()
    }
    // fontLibraryReady gates the shell render (see live-resize effect above).
  }, [sheets, fontLibraryReady, t])

  useEffect(() => {
    const shell = shellRef.current
    if (!shell || !fontLibraryReady || !sheets) return

    // Shared with the Word picker: family/display names + pinyin aliases.
    const fontSearchTerms = buildFontSearchTerms(fontFaces)

    // Scanned system-font inventory drives font-picker width (longest name).
    const systemFontDisplayNames = collectSystemFontDisplayNames(fontFaces)

    const decoratePicker = (popup: HTMLElement) => {
      if (popup.dataset.excelPickerSearchReady === 'true') return

      const kind = getExcelToolbarPickerKindForPicker(popup)
      if (!kind) return

      const container = popup.closest<HTMLElement>('.fortune-toobar-combo-container')
      const select = popup.querySelector<HTMLElement>('.fortune-toolbar-select')
      if (!container || !select) return

      if (kind === 'font') orderExcelFontPickerOptions(select, fontFaces)

      popup.dataset.excelPickerSearchReady = 'true'
      popup.dataset.excelPickerKind = kind

      if (kind === 'font-size') {
        // Font size dropdown: WPS-style Chinese typography sizes (初号–八号) followed by numeric pt sizes.
        popup.dataset.excelPickerSearchReady = 'true'
        popup.dataset.excelPickerKind = 'font-size'

        popup.style.whiteSpace = 'normal'
        popup.style.minWidth = '72px'
        popup.style.width = '76px'
        popup.style.maxWidth = '88px'
        popup.style.boxSizing = 'border-box'
        popup.style.overflow = 'hidden'
        select.style.minWidth = '100%'
        select.style.width = '100%'
        select.style.maxWidth = '100%'
        select.style.boxSizing = 'border-box'

        const buildSizeOption = (label: string, pt: number) => {
          const opt = document.createElement('div')
          opt.className = 'fortune-toolbar-select-option'
          opt.tabIndex = 0
          opt.dataset.fontSizePt = String(pt)
          const textDiv = document.createElement('div')
          textDiv.className = 'fortuen-toolbar-text'
          textDiv.textContent = label
          opt.appendChild(textDiv)
          return opt
        }

        select.innerHTML = ''
        for (const item of CHINESE_FONT_SIZES) {
          select.appendChild(buildSizeOption(item.label, item.pt))
        }
        for (const pt of EXCEL_NUMERIC_FONT_SIZES) {
          select.appendChild(buildSizeOption(String(pt), pt))
        }

        const comboText = container.querySelector<HTMLElement>('.fortune-toolbar-combo-text')
          ?.textContent?.trim() || ''
        const selectionAtOpen = workbookRef.current?.getSelection()

        const closePicker = () => {
          container.querySelector<HTMLElement>('.fortune-toolbar-combo-arrow')?.click()
        }

        const applyFontSize = (size: number) => {
          const api = workbookRef.current
          const selection = api?.getSelection() || selectionAtOpen
          if (api && selection?.length) {
            api.setCellFormatByRange('fs', size, selection)
            scheduleExcelCanvasRefresh()
          }
          const textSpan = container.querySelector<HTMLElement>('.fortune-toolbar-combo-text')
          if (textSpan) textSpan.textContent = String(size)
          closePicker()
        }

        const options = Array.from(select.querySelectorAll<HTMLElement>('.fortune-toolbar-select-option'))
        for (const option of options) {
          const valStr = option.textContent?.trim() || ''
          const size = parseExcelFontSizeForPicker(valStr)
          const isActive = valStr === comboText || (size !== null && Number(comboText) === size)
          option.classList.toggle('excel-toolbar-picker-option-active', isActive)

          option.onclick = (e) => {
            e.stopPropagation()
            if (size !== null) {
              applyFontSize(size)
            } else {
              closePicker()
            }
          }
        }

        const activeOption = options.find((opt) => opt.classList.contains('excel-toolbar-picker-option-active'))
        if (activeOption) {
          requestAnimationFrame(() => {
            activeOption.scrollIntoView({ block: 'nearest' })
          })
        }
        return
      }

      const copy = getExcelPickerCopyForPicker(
        kind,
        language,
        {
          font: t('excelEditor.fontSearchPlaceholder'),
          fontSize: t('excelEditor.fontSizeSearchPlaceholder'),
          format: t('excelEditor.formatSearchPlaceholder'),
        },
      )
      const searchHeader = document.createElement('div')
      searchHeader.className = 'excel-toolbar-picker-search'

      const input = document.createElement('input')
      input.className = 'excel-toolbar-picker-search-input'
      // Use text (not search) so Chromium does not reserve a clear-button gutter
      // that shortens the field and paints a dark strip on the trailing edge.
      input.type = 'text'
      input.inputMode = 'search'
      input.autocomplete = 'off'
      input.spellcheck = false
      input.placeholder = copy.placeholder
      input.title = copy.placeholder
      input.dir = language === 'ar' ? 'rtl' : 'ltr'
      input.setAttribute('role', 'combobox')
      input.setAttribute('aria-autocomplete', 'both')
      input.setAttribute('aria-expanded', 'true')
      input.setAttribute('aria-label', copy.placeholder)
      input.setAttribute(
        'data-testid',
        kind === 'font' ? 'excel-font-search' : 'excel-format-search',
      )
      searchHeader.append(input)

      const empty = document.createElement('div')
      empty.className = 'excel-toolbar-picker-empty'
      empty.hidden = true
      // Pin search outside the scrolling option list so rows never paint through it.
      // (Sticky inside .fortune-toolbar-select still let options slide under the field.)
      popup.insertBefore(searchHeader, select)
      select.append(empty)

      // Per kind + language strategy (font / format / font-size differ).
      // Font: scanned system-font inventory; format/size: list labels only.
      fitExcelToolbarPickerWidth(
        popup,
        select,
        input,
        copy.placeholder,
        kind,
        language,
        kind === 'font' ? systemFontDisplayNames : [],
      )

      const getOptions = () => Array.from(select.children).filter(
        (child): child is HTMLElement => child instanceof HTMLElement
          && child.classList.contains('fortune-toolbar-select-option'),
      )
      const getVisibleOptions = () => getOptions().filter((option) => !option.hidden)
      const comboText = container.querySelector<HTMLElement>('.fortune-toolbar-combo-text')
        ?.textContent?.trim() || ''
      const selectionAtOpen = workbookRef.current?.getSelection()
      let activeOption: HTMLElement | null = null

      const setActiveOption = (option: HTMLElement | null, scrollIntoView = false) => {
        for (const candidate of getOptions()) {
          candidate.classList.toggle('excel-toolbar-picker-option-active', candidate === option)
        }
        activeOption = option
        if (scrollIntoView) option?.scrollIntoView({ block: 'nearest' })
      }

      const filterOptions = (resetActive = false) => {
        const query = normalizeExcelPickerSearchText(input.value)
        const visibleOptions: HTMLElement[] = []

        for (const option of getOptions()) {
          const name = option.textContent?.trim() || ''
          const searchableTerms = kind === 'font'
            ? [name, ...(fontSearchTerms.get(normalizeSystemFontFamilyName(name)) || [])]
            : [name]
          const matches = !query || searchableTerms.some(
            (term) => normalizeExcelPickerSearchText(term).includes(query),
          )
          option.hidden = !matches
          option.setAttribute('aria-hidden', String(!matches))
          if (matches) visibleOptions.push(option)
        }

        if (resetActive || !activeOption || activeOption.hidden) {
          const current = normalizeExcelPickerSearchText(comboText)
          const exact = query && kind === 'font'
            ? visibleOptions.find((option) => {
              const name = option.textContent?.trim() || ''
              const terms = [name, ...(fontSearchTerms.get(normalizeSystemFontFamilyName(name)) || [])]
              return terms.some((term) => normalizeExcelPickerSearchText(term) === query)
            })
            : undefined
          const selected = !query && current
            ? visibleOptions.find(
              (option) => normalizeExcelPickerSearchText(option.textContent?.trim() || '') === current,
            )
            : undefined
          setActiveOption(exact || selected || visibleOptions[0] || null)
        }

        const showEmpty = query.length > 0 && visibleOptions.length === 0
        empty.hidden = !showEmpty
        if (showEmpty) empty.textContent = copy.empty
      }

      const closePicker = () => {
        container.querySelector<HTMLElement>('.fortune-toolbar-combo-arrow')?.click()
      }

      const applyCellFormat = (attribute: 'ff' | 'fs', value: string | number) => {
        const api = workbookRef.current
        const selection = api?.getSelection() || selectionAtOpen
        if (!api || !selection?.length) return false
        api.setCellFormatByRange(attribute, value, selection)
        return true
      }

      const applyOption = (option: HTMLElement) => {
        const optionValue = option.textContent?.trim() || ''
        if (!optionValue) return

        if (kind === 'font') {
          if (applyCellFormat('ff', optionValue)) closePicker()
          else option.click()
          return
        }

        if (kind === 'format') {
          // Number formats are applied through Fortune's own option handler.
          option.click()
          return
        }

        const size = parseExcelFontSizeForPicker(optionValue)
        if (size !== null && applyCellFormat('fs', size)) closePicker()
        else option.click()
      }

      const applyInput = () => {
        const typedValue = input.value.trim()
        const visibleOptions = getVisibleOptions()

        if (kind === 'format') {
          if (activeOption) {
            applyOption(activeOption)
            return
          }
          if (visibleOptions[0]) applyOption(visibleOptions[0])
          return
        }

        if (activeOption) {
          applyOption(activeOption)
          return
        }
        if (visibleOptions[0]) {
          applyOption(visibleOptions[0])
          return
        }
        if (typedValue && applyCellFormat('ff', typedValue)) closePicker()
      }

      const moveActiveOption = (direction: 1 | -1) => {
        const visibleOptions = getVisibleOptions()
        if (!visibleOptions.length) return
        const currentIndex = activeOption ? visibleOptions.indexOf(activeOption) : -1
        const nextIndex = currentIndex < 0
          ? direction === 1 ? 0 : visibleOptions.length - 1
          : (currentIndex + direction + visibleOptions.length) % visibleOptions.length
        setActiveOption(visibleOptions[nextIndex], true)
      }

      input.addEventListener('input', (event) => {
        event.stopPropagation()
        filterOptions(true)
      })
      input.addEventListener('change', (event) => event.stopPropagation())
      input.addEventListener('beforeinput', (event) => event.stopPropagation())
      input.addEventListener('compositionstart', (event) => event.stopPropagation())
      input.addEventListener('compositionupdate', (event) => event.stopPropagation())
      input.addEventListener('compositionend', (event) => event.stopPropagation())
      input.addEventListener('keydown', (event) => {
        // Fortune's worksheet keyboard handler is attached above this popup.
        // Keep normal typing inside the editable picker instead of letting the
        // worksheet consume the key and steal focus from the input.
        event.stopPropagation()
        if (event.isComposing || event.keyCode === 229) return

        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          event.stopPropagation()
          moveActiveOption(event.key === 'ArrowDown' ? 1 : -1)
          return
        }

        if (event.key === 'Enter') {
          event.preventDefault()
          event.stopPropagation()
          applyInput()
          return
        }

        if (event.key === 'Tab') {
          event.stopPropagation()
          applyInput()
          return
        }

        if (event.key === 'Escape') {
          event.preventDefault()
          closePicker()
        }
      })
      input.addEventListener('keyup', (event) => event.stopPropagation())
      input.addEventListener('keypress', (event) => event.stopPropagation())

      filterOptions(true)
      requestAnimationFrame(() => {
        if (popup.isConnected) input.focus({ preventScroll: true })
      })
    }

    const isFontSizeComboContainer = (container: HTMLElement | null): boolean => {
      if (!container) return false
      const button = container.querySelector<HTMLElement>('.fortune-toolbar-combo-button')
      const label = [button?.getAttribute('aria-label'), button?.dataset.tips]
        .filter(Boolean)
        .join(' ')
        .toLocaleLowerCase()
      if (EXCEL_FONT_SIZE_LABEL_RE.test(label)) return true
      const text = container.querySelector<HTMLElement>('.fortune-toolbar-combo-text')?.textContent?.trim()
      if (text && /^\d+(?:\.\d+)?$/.test(text)) return true
      return false
    }

    const startFontSizeInlineEdit = (container: HTMLElement, button: HTMLElement) => {
      const combo = button.closest<HTMLElement>('.fortune-toolbar-combo')
      const textSpan = button.querySelector<HTMLElement>('.fortune-toolbar-combo-text')
      const currentText = textSpan?.textContent?.trim() || '11'

      // Check if already editing
      let input = button.querySelector<HTMLInputElement>('.excel-font-size-toolbar-input')
      if (input && input.style.display !== 'none') {
        input.focus()
        input.select()
        return
      }

      container.dataset.excelFontSizeEditing = 'true'
      button.dataset.excelFontSizeEditing = 'true'
      if (combo) combo.dataset.excelFontSizeEditing = 'true'

      if (textSpan) textSpan.style.display = 'none'

      if (!input) {
        input = document.createElement('input')
        input.type = 'text'
        input.className = 'excel-font-size-toolbar-input'
        input.autocomplete = 'off'
        input.spellcheck = false
        input.setAttribute('aria-label', 'Font Size')
        input.setAttribute('data-testid', 'excel-font-size-toolbar-input')
        button.appendChild(input)
      }

      input.style.display = 'inline-block'
      input.value = currentText

      const api = workbookRef.current
      const selectionAtStart = api?.getSelection()

      let committed = false

      const commit = () => {
        if (committed) return
        committed = true

        const val = input!.value.trim()
        const size = parseExcelFontSizeForPicker(val)
        if (size !== null && api) {
          const targetSel = (selectionAtStart && selectionAtStart.length > 0)
            ? selectionAtStart
            : api.getSelection()
          if (targetSel?.length) {
            api.setCellFormatByRange('fs', size, targetSel)
            if (textSpan) textSpan.textContent = String(size)
            scheduleExcelCanvasRefresh()
          }
        }
        cleanup()
      }

      const cancel = () => {
        if (committed) return
        committed = true
        cleanup()
      }

      const cleanup = () => {
        if (input) {
          input.style.display = 'none'
          input.removeEventListener('keydown', onKeyDown)
          input.removeEventListener('blur', onBlur)
          input.removeEventListener('input', onInput)
          input.remove()
        }
        if (textSpan) textSpan.style.display = ''
        delete container.dataset.excelFontSizeEditing
        delete button.dataset.excelFontSizeEditing
        if (combo) delete combo.dataset.excelFontSizeEditing
      }

      const onKeyDown = (e: KeyboardEvent) => {
        e.stopPropagation()
        if (e.isComposing || e.keyCode === 229) return

        if (e.key === 'Enter') {
          e.preventDefault()
          commit()
          shell.querySelector<HTMLElement>('.fortune-sheet-overlay')?.focus({ preventScroll: true })
        } else if (e.key === 'Escape') {
          e.preventDefault()
          cancel()
          shell.querySelector<HTMLElement>('.fortune-sheet-overlay')?.focus({ preventScroll: true })
        } else if (e.key === 'Tab') {
          e.preventDefault()
          commit()
        }
      }

      const onBlur = (e: FocusEvent) => {
        if (e.relatedTarget && button.contains(e.relatedTarget as Node)) return
        commit()
      }

      const onInput = (e: Event) => {
        e.stopPropagation()
      }

      input.addEventListener('keydown', onKeyDown)
      input.addEventListener('blur', onBlur)
      input.addEventListener('input', onInput)

      requestAnimationFrame(() => {
        if (input && input.isConnected) {
          input.focus({ preventScroll: true })
          input.select()
        }
      })
    }

    const handleFontSizeButtonPointerDown = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      if (!target) return
      if (target.classList.contains('excel-font-size-toolbar-input')) return

      const button = target.closest<HTMLElement>('.fortune-toolbar-combo-button')
      if (!button) return
      const container = button.closest<HTMLElement>('.fortune-toobar-combo-container')
      if (!container || !isFontSizeComboContainer(container)) return

      event.preventDefault()
      event.stopPropagation()

      const openPopup = container.querySelector<HTMLElement>('.fortune-toolbar-combo-popup')
      if (openPopup) {
        container.querySelector<HTMLElement>('.fortune-toolbar-combo-arrow')?.click()
      }

      startFontSizeInlineEdit(container, button)
    }

    const handleFontSizeButtonClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      if (!target) return
      if (target.classList.contains('excel-font-size-toolbar-input')) return

      const button = target.closest<HTMLElement>('.fortune-toolbar-combo-button')
      if (!button) return
      const container = button.closest<HTMLElement>('.fortune-toobar-combo-container')
      if (!container || !isFontSizeComboContainer(container)) return

      event.preventDefault()
      event.stopPropagation()
    }

    const handleColorButtonClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null
      if (!target) return
      if (target.closest('.fortune-toolbar-combo-popup, #fortune-custom-color, #fortune-change-color')) return

      const button = target.closest<HTMLElement>('.fortune-toolbar-combo-button, .fortune-toolbar-combo')
      if (!button) return
      const container = button.closest<HTMLElement>('.fortune-toobar-combo-container')
      if (!container || !isExcelColorCombo(container)) return

      if (target.closest('.fortune-toolbar-combo-arrow')) return

      event.preventDefault()
      event.stopPropagation()

      const arrow = container.querySelector<HTMLElement>('.fortune-toolbar-combo-arrow')
      arrow?.click()
    }

    const decorateOpenPickers = () => {
      shell.querySelectorAll<HTMLElement>('.fortune-toobar-combo-container').forEach((container) => {
        if (isExcelFontColorCombo(container)) {
          container.dataset.excelColorCombo = 'font-color'
        } else if (isExcelBgColorCombo(container)) {
          container.dataset.excelColorCombo = 'background'
        }
      })
      shell.querySelectorAll<HTMLElement>('.fortune-toolbar-combo-popup').forEach(decoratePicker)
      shell.querySelectorAll<HTMLElement>('#fortune-custom-color, #fortune-change-color').forEach((container) => {
        mountExcelCircularColorPicker(container)
      })
    }

    let decorationTimer: number | null = null
    const schedulePickerDecoration = () => {
      if (decorationTimer !== null) return
      decorationTimer = window.setTimeout(() => {
        decorationTimer = null
        decorateOpenPickers()
      }, 0)
    }

    const handleToolbarComboClick = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (!target.closest('.fortune-toolbar-combo-button, .fortune-toolbar-combo-arrow')) return
      schedulePickerDecoration()
    }

    const pickerObserver = new MutationObserver(schedulePickerDecoration)
    pickerObserver.observe(shell, { childList: true, subtree: true })
    shell.addEventListener('mousedown', handleFontSizeButtonPointerDown, true)
    shell.addEventListener('click', handleFontSizeButtonClick, true)
    shell.addEventListener('click', handleColorButtonClick, true)
    shell.addEventListener('click', handleToolbarComboClick, true)
    decorateOpenPickers()

    return () => {
      pickerObserver.disconnect()
      shell.removeEventListener('mousedown', handleFontSizeButtonPointerDown, true)
      shell.removeEventListener('click', handleFontSizeButtonClick, true)
      shell.removeEventListener('click', handleColorButtonClick, true)
      shell.removeEventListener('click', handleToolbarComboClick, true)
      if (decorationTimer !== null) window.clearTimeout(decorationTimer)
    }
  }, [fontFaces, fontLibraryReady, language, sheets])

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
    if (suppressDirtyRef.current || dirtyReportedRef.current) return
    if (contentReferencesUnchanged && dirtyCheckTimerRef.current === null) return
    scheduleDirtyCheck()
  }, [scheduleDirtyCheck])

  const handleInitialOperations = useCallback((operations: Op[]) => {
    if (!suppressDirtyRef.current || dirtyReportedRef.current) return
    // Fortune uses noHistory for workbook hydration. Regular keyboard/paste
    // transactions report actual sheet-data patches, not selection alone.
    if (!operations.some(({ id, path, op }) =>
      (Boolean(id) && path[0] === 'data')
      || op === 'insertRowCol' || op === 'deleteRowCol',
    )) return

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
    if (!api || readyRef.current) return
    readyRef.current = true
    documentBridge.setExcel(api, filePath)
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
        const newDpr = window.devicePixelRatio || 1
        const liveCtx = getFortuneLiveContext(shellRef.current)
        if (liveCtx) liveCtx.devicePixelRatio = newDpr
        window.dispatchEvent(new Event('resize'))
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

  if (error) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-sm text-destructive">
        {t('excelEditor.cannotLoadGeneric')}
      </div>
    )
  }

  if (!sheets || !fontLibraryReady) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
        <WaitingText
          text={sheets ? t('appShell.loadingSystemFonts') : t('excelEditor.loading')}
        />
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
        key={`${filePath}:${workbookLanguage}`}
        ref={handleWorkbookRef}
        data={sheets}
        onChange={handleChange}
        onOp={watchInitialEdits ? handleInitialOperations : undefined}
        lang={workbookLanguage}
        defaultFontSize={DEFAULT_SPREADSHEET_FONT_SIZE}
      />
    </div>
  )
}
