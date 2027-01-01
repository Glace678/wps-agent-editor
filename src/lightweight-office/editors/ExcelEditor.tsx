import { AppError, desktopApi } from '@/platform'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Info, X } from 'lucide-react'
import '../../../node_modules/@fortune-sheet/react/dist/index.css'
import '../fortune-sheet-theme.css'
import { Workbook } from '@fortune-sheet/react'
import type { WorkbookInstance } from '@fortune-sheet/react'
import { clearMeasureTextCache, defaultSettings, selectionCache, type Op, type Sheet } from '@fortune-sheet/core'
import { useTranslation } from '@/lib/i18n/runtime'
import { WaitingText } from '@/components/ui/animated-ellipsis'
import { LiveFeedback } from '@/components/ui/live-feedback'
import { registerDocumentDirtyProbe, useEditorStore } from '@/stores/editor.store'
import type { DocumentEvent } from '@/types/document'
import { documentBridge } from '../agent/document-bridge'
import { isExcelWorkbookEditingCell, parseA1Ref } from '../agent/excel-document-ops'
import {
  getExtension,
  readSpreadsheetBuffer,
  readSpreadsheetTransferableBuffer,
  saveFileBuffer,
} from '../utils/file-io'
import {
  beginPendingConflictReload,
  cancelPendingConflictReload,
  checkSaveConflict,
  isFileConflictError,
  rejectPendingConflictReload,
  resolveFileConflictChoice,
  resolvePendingConflictReload,
  toSaveBaseline,
  type FileBaselineStat,
  type PendingConflictReload,
} from '../utils/save-conflict'
import { selectGuardedSaveAsPath } from '../utils/save-as-guard'
import { confirmDialog } from '@/platform/dialogs'
import { configureFortuneRendering, registerExcelRenderingShell } from '../utils/fortune-rendering'
import { isSamePath } from '@/lib/path'
import {
  isLoadedExcelWorkbookCurrent,
  resolveExcelWorkbookData,
  type LoadedExcelWorkbook,
} from '../utils/excel-workbook-identity'
import { excelSheetsShareContentReferences, fingerprintExcelSheets } from '../utils/excel-dirty'
import type {
  XlsxUnmodeledPartCounts,
  XlsxUnmodeledPartsDetectionResult,
  XlsxWorkbookMetadata,
} from '../utils/xlsx-convert'
import { evaluatePreservedPartsForExport } from '../utils/xlsx-preserved-parts'
import { attachWorkbookMetadataToSheets } from '../utils/xlsx-defined-names'
import { DEFAULT_SPREADSHEET_FONT_SIZE } from '../utils/xlsx-defaults'
import { csvBufferToSheets, sheetsToCsvBuffer } from '../utils/xlsx-csv'
import { importXlsxWorkbook } from '../utils/xlsx-import-client'
import {
  decodeXlsxImportChunkedPayloadAsync,
  decodeXlsxImportPayload,
  isXlsxImportAbortError,
  isXlsxImportChunkedPayload,
  type XlsxImportChunkedPayload,
  type XlsxImportSerializedPayload,
} from '../utils/xlsx-import-protocol'
import { exportSheetsToXlsxBuffer } from '../utils/xlsx-export-worker-client'
import {
  canWorkbookCellCountFitInCache,
  getCachedWorkbookEntry,
  hasCachedWorkbookSheets,
  invalidateCachedWorkbookSheets,
  normalizeWorkbookCacheKey,
  setCachedWorkbookSheets,
} from '../utils/xlsx-workbook-cache'
import { createFallbackSystemFontFaces, getCachedSystemFontFaces, loadSystemFontFaces, type SystemFontFace } from '../utils/system-fonts'
import { attachExcelLiveResize, type FortuneWorkbookApiLike } from '../utils/excel-live-resize'
import { attachExcelFrameScroll } from '../utils/excel-frame-scroll'
import { attachExcelToolbarPopupBoundary } from '../utils/excel-toolbar-popup-boundary'
import {
  createExcelHiddenEvictionController,
  getCappedExcelDevicePixelRatio,
  releaseExcelCanvases,
} from '../utils/excel-viewport-lifecycle'
import { clearExcelPickerWidthCache } from '../utils/excel-picker-width'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import {
  resolveExcelShortcutCommand,
  shouldIgnoreExcelShortcutEvent,
  type ExcelShortcutCommand,
} from '../utils/excel-shortcut-dispatch'
import { useExcelToolbarColors } from './use-excel-toolbar-colors'
import { useExcelInputStyle } from './use-excel-input-style'
import { useExcelViewportLayout } from './use-excel-viewport-layout'
import {
  isWindowEffectivelyHidden,
  subscribeWindowOccluded,
  subscribeWindowScaleFactor,
} from '@/lib/window-events'
import { useExcelFontPickers } from './use-excel-font-pickers'
import type { ExcelPrintController } from '../excel-print'
import { isEditable, showPasteHint } from '@/lib/clipboard-paste'
import {
  EXCEL_IMAGE_PASTE_UNSUPPORTED_HINT,
  isImageOnlyClipboardData,
  readExcelClipboardForPaste,
} from '../utils/excel-clipboard-paste'
import { ensureImeCompositionTracking, isImeComposing } from '@/lib/ime'
import { runWithoutGlobalOfficeShortcuts } from '@/lib/office-shortcuts'
import { isSaveCancelledError, registerActiveEditorCommands } from '../document-shortcuts'

configureFortuneRendering()

interface ExcelEditorProps {
  filePath: string
  onReady: () => void
  onDirty: () => void
  onDirtyChange?: (dirty: boolean) => void
  onSaveSuccess: (savedPath?: string) => void
  onRegisterSave: (fn: (() => Promise<void>) | null) => void
  onRegisterPrint?: (fn: (() => void) | null) => void
}

interface IdleCallbackWindow {
  requestIdleCallback?: (callback: () => void, options?: { timeout: number }) => number
  cancelIdleCallback?: (id: number) => void
}

function scheduleDeferredWorkbookCacheWrite(
  task: () => void,
  onCancel?: () => void,
): () => void {
  const idleWin = window as Window & IdleCallbackWindow
  let active = true
  if (typeof idleWin.requestIdleCallback === 'function') {
    const idleId = idleWin.requestIdleCallback(() => {
      if (active) {
        active = false
        task()
      }
    }, { timeout: 1500 })
    return () => {
      if (active) {
        active = false
        idleWin.cancelIdleCallback?.(idleId)
        onCancel?.()
      }
    }
  }
  const timerId = window.setTimeout(() => {
    if (active) {
      active = false
      task()
    }
  }, 50)
  return () => {
    if (active) {
      active = false
      window.clearTimeout(timerId)
      onCancel?.()
    }
  }
}

const LEGACY_SPREADSHEET_EXTENSIONS = new Set(['xls', 'ods'])

let excelPrintModulePromise: Promise<typeof import('../excel-print')> | null = null

function loadExcelPrint(): Promise<typeof import('../excel-print')> {
  if (excelPrintModulePromise !== null) {
    return excelPrintModulePromise
  }
  const pending = import('../excel-print').catch((error: unknown) => {
    if (excelPrintModulePromise === pending) {
      excelPrintModulePromise = null
    }
    throw error
  })
  excelPrintModulePromise = pending
  return pending
}

function isLegacySpreadsheetFile(filePath: string): boolean {
  return LEGACY_SPREADSHEET_EXTENSIONS.has(getExtension(filePath))
}

function resolveSavePathForSpreadsheet(filePath: string): string {
  const ext = getExtension(filePath)
  return ext === 'xlsx' || ext === 'csv'
    ? filePath
    : filePath.replace(/\.[^./\\]+$/i, '.xlsx')
}

const DIRTY_CHECK_SETTLE_MS = 120
export const EXCEL_SETTLE_WINDOW_MS = 500
export const EXCEL_AGENT_ECHO_TIMEOUT_MS = 150

export interface ExcelGuardState {
  mountedWorkbookKey: string | null
  ready: boolean
  suppressDirty: boolean
  watchInitialEdits: boolean
  dirtyReported: boolean
  pendingAgentEcho: boolean
}

export function buildExcelWorkbookKey(
  filePath: string,
  reloadToken: number,
  workbookLanguage: string,
): string {
  return `${filePath}:${reloadToken}:${workbookLanguage}`
}

export function createExcelGuardState(): ExcelGuardState {
  return {
    mountedWorkbookKey: null,
    ready: false,
    suppressDirty: true,
    watchInitialEdits: true,
    dirtyReported: false,
    pendingAgentEcho: false,
  }
}

/**
 * Re-arms the post-remount settle guard when `workbookKey` changes (e.g. UI
 * language switch) while preserving `dirtyReported` and in-memory sheets.
 */
export function resetGuardForWorkbookKeyChange(state: ExcelGuardState): void {
  state.ready = false
  state.suppressDirty = true
  state.watchInitialEdits = true
  state.pendingAgentEcho = false
}

/**
 * Evaluates a `handleWorkbookRef(api)` attachment for `workbookKey`.
 * Returns `true` when a new workbook instance mounted and needs a fresh settle
 * timer, or `false` for normal Fortune imperative handle refreshes on the same
 * `workbookKey`.
 */
export function attachWorkbookForKey(
  state: ExcelGuardState,
  workbookKey: string,
): boolean {
  if (state.ready && state.mountedWorkbookKey === workbookKey) {
    return false
  }
  state.mountedWorkbookKey = workbookKey
  state.ready = true
  state.suppressDirty = true
  state.watchInitialEdits = true
  state.pendingAgentEcho = false
  return true
}

/** Completes the post-mount settle window and clears any residual echo flag. */
export function completeWorkbookSettle(state: ExcelGuardState): void {
  state.suppressDirty = false
  state.watchInitialEdits = false
  state.pendingAgentEcho = false
}

/**
 * Records an Excel agent mutation during the settle window so the editor can
 * drain `documentBridge`'s one-shot `pendingAgentEcho` before a genuine user
 * edit arrives.
 */
export function recordExcelAgentMutationDuringSettle(
  state: ExcelGuardState,
  event: Pick<DocumentEvent, 'engine' | 'type' | 'message' | 'position' | 'range'>,
): boolean {
  if (event.engine !== 'excel') return false
  const isAgentMutation =
    (event.type === 'revision-changed' && event.message !== 'user-edit')
    || (event.type === 'operation-applied' && (event.position !== undefined || event.range !== undefined))
  if (!isAgentMutation || !state.suppressDirty) return false
  state.pendingAgentEcho = true
  return true
}

export interface HandleChangeBridgeDecision {
  markUserEditCount: number
  consumedPendingEcho: boolean
  suppressed: boolean
}

export function evaluateExcelChangeForBridge(
  state: ExcelGuardState,
  options: { contentReferencesUnchanged: boolean; isAgentMutating: boolean },
): HandleChangeBridgeDecision {
  if (state.suppressDirty) {
    if (!options.contentReferencesUnchanged && !options.isAgentMutating && state.pendingAgentEcho) {
      state.pendingAgentEcho = false
      return { markUserEditCount: 1, consumedPendingEcho: true, suppressed: true }
    }
    return { markUserEditCount: 0, consumedPendingEcho: false, suppressed: true }
  }
  if (!options.contentReferencesUnchanged && !options.isAgentMutating) {
    return { markUserEditCount: 1, consumedPendingEcho: false, suppressed: false }
  }
  return { markUserEditCount: 0, consumedPendingEcho: false, suppressed: false }
}

export interface HandleInitialOperationsDecision {
  markUserEditCount: number
  consumedPendingEcho: boolean
}

export function evaluateInitialOperationsForBridge(
  state: ExcelGuardState,
  options: { isAgentMutating: boolean },
): HandleInitialOperationsDecision {
  if (options.isAgentMutating) {
    return { markUserEditCount: 0, consumedPendingEcho: false }
  }
  if (state.pendingAgentEcho) {
    state.pendingAgentEcho = false
    return { markUserEditCount: 2, consumedPendingEcho: true }
  }
  return { markUserEditCount: 1, consumedPendingEcho: false }
}

// Fortune Sheet's default cellContextMenu exposes an unimplemented "chart"
// entry with no handler in @fortune-sheet/react; omit it explicitly.
const EXCEL_CELL_CONTEXT_MENU = (defaultSettings.cellContextMenu ?? []).filter(
  (item) => item !== 'chart',
)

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

function isNonCanvasExcelEditableFocused(
  shell: HTMLElement | null,
  api: { isEditingCell?: () => boolean } | null,
): boolean {
  const active = document.activeElement
  if (!(active instanceof Element) || !isEditable(active)) return false
  if (shell && shell.contains(active) && active.closest('.luckysheet-cell-input')) {
    return Boolean(api?.isEditingCell?.())
  }
  return true
}

type ExcelWorkbookHandle = WorkbookInstance & {
  setToolbarWidth?: (width: number | null) => void
  syncViewportSize?: (forceRedraw?: boolean) => void
  isEditingCell?: () => boolean
  runToolbarCommand?: (command: ExcelShortcutCommand) => boolean
}

const EXCEL_CELL_EDIT_COMMIT_MAX_FRAMES = 6
const EXCEL_IME_COMMIT_WAIT_TIMEOUT_MS = 5000

function normalizeCellInputText(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n')
  return normalized === '\n' ? '' : normalized
}

function getActiveExcelEditInputs(shell: HTMLElement | null): {
  cellInput: HTMLElement | null
  fxInput: HTMLElement | null
  isCellInputFocused: boolean
  isFxInputFocused: boolean
} {
  const cellInput = shell?.querySelector<HTMLElement>('.luckysheet-cell-input') ?? null
  const fxInput = shell?.querySelector<HTMLElement>('#luckysheet-functionbox-cell') ?? null
  const active = document.activeElement
  const inShell = Boolean(active instanceof Element && shell?.contains(active))
  const isCellInputFocused = Boolean(inShell && active instanceof Element && active.closest('.luckysheet-cell-input'))
  const isFxInputFocused = Boolean(inShell && active instanceof Element && active.closest('#luckysheet-functionbox-cell'))
  return { cellInput, fxInput, isCellInputFocused, isFxInputFocused }
}

function getActiveCellOriginalTexts(api: ExcelWorkbookHandle | null): string[] | null {
  if (!api) return null
  try {
    const selection = api.getSelection?.()
    const first = Array.isArray(selection)
      ? selection[0] as { row?: number[]; column?: number[]; row_focus?: number; column_focus?: number } | undefined
      : undefined
    if (!first) return null
    const row = first.row_focus ?? first.row?.[0]
    const col = first.column_focus ?? first.column?.[0]
    if (typeof row !== 'number' || typeof col !== 'number') return null
    const sheet = api.getSheet?.()
    const flowdata = sheet?.data
    if (!Array.isArray(flowdata)) return null
    const cell = flowdata[row]?.[col] as {
      v?: unknown
      m?: unknown
      f?: unknown
      ct?: { t?: string; s?: Array<{ v?: unknown }> }
    } | null | undefined
    if (cell == null) return ['']
    if (typeof cell.f === 'string' && cell.f.length > 0) {
      return [cell.f]
    }
    if (cell.ct?.t === 'inlineStr' && Array.isArray(cell.ct.s)) {
      const joined = cell.ct.s.map((segment) => (segment?.v == null ? '' : String(segment.v))).join('')
      return [normalizeCellInputText(joined)]
    }
    const candidates: string[] = []
    const raw = cell.v == null ? '' : String(cell.v)
    candidates.push(normalizeCellInputText(raw))
    if (cell.m != null) {
      const display = normalizeCellInputText(String(cell.m))
      if (!candidates.includes(display)) candidates.push(display)
    }
    return candidates
  } catch {
    return null
  }
}

function hasUncommittedExcelCellEdit(
  shell: HTMLElement | null,
  api: ExcelWorkbookHandle | null,
): boolean {
  const isEditingApi = Boolean(api?.isEditingCell?.())
  const { cellInput, fxInput, isFxInputFocused } = getActiveExcelEditInputs(shell)
  // FortuneSheet keeps .luckysheet-cell-input in the DOM with zIndex:-1 and empty
  // innerHTML when a cell is merely selected (not editing). Only treat cellInput
  // as an active edit when FortuneSheet's isEditingCell() is true.
  if (!isEditingApi && !isFxInputFocused) return false

  const activeInput = isFxInputFocused ? fxInput : (cellInput ?? fxInput)
  if (!activeInput) return isEditingApi

  const originalTexts = getActiveCellOriginalTexts(api)
  if (!originalTexts) return true

  const currentText = normalizeCellInputText(activeInput.innerText ?? activeInput.textContent ?? '')
  return !originalTexts.includes(currentText)
}

function isExcelImeComposingNow(target: HTMLElement | null): boolean {
  const tracker = ensureImeCompositionTracking(document)
  if (tracker?.composing) return true
  if (target && isImeComposing({ target })) return true
  return false
}

function waitForAnimationFrame(): Promise<void> {
  return new Promise((resolve) => {
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => resolve())
      return
    }
    setTimeout(resolve, 16)
  })
}

async function waitForExcelImeCompositionEnd(
  target: HTMLElement | null,
  isCurrent: () => boolean,
  timeoutMs = EXCEL_IME_COMMIT_WAIT_TIMEOUT_MS,
): Promise<boolean> {
  if (!isExcelImeComposingNow(target)) return true

  const completed = await new Promise<boolean>((resolve) => {
    let settled = false
    const finish = (value: boolean) => {
      if (settled) return
      settled = true
      document.removeEventListener('compositionend', onCompositionEnd, true)
      window.clearTimeout(timer)
      window.clearInterval(pollTimer)
      resolve(value)
    }
    const onCompositionEnd = () => finish(true)
    const timer = window.setTimeout(() => finish(!isExcelImeComposingNow(target)), timeoutMs)
    const pollTimer = window.setInterval(() => {
      if (!isCurrent()) {
        finish(false)
      } else if (!isExcelImeComposingNow(target)) {
        finish(true)
      }
    }, 50)
    document.addEventListener('compositionend', onCompositionEnd, true)
  })

  if (!completed || !isCurrent()) return false
  // Allow the browser to flush the committed composition text into contenteditable.
  await Promise.resolve()
  await waitForAnimationFrame()
  return isCurrent() && !isExcelImeComposingNow(target)
}

function dispatchExcelOverlayKeyChord(
  shell: HTMLElement | null,
  key: string,
  code: string,
): boolean {
  const overlay = shell?.querySelector<HTMLElement>('.fortune-sheet-overlay')
  if (!overlay) return false
  try {
    overlay.focus({ preventScroll: true })
  } catch {
    overlay.focus()
  }
  runWithoutGlobalOfficeShortcuts(() => {
    overlay.dispatchEvent(new KeyboardEvent('keydown', {
      key,
      code,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    }))
  })
  return true
}

function dispatchExcelSyntheticPaste(
  overlay: HTMLElement,
  payload: { html: string; text: string },
  textOnly: boolean,
): boolean {
  if (typeof DataTransfer === 'undefined' || typeof ClipboardEvent === 'undefined') {
    return false
  }
  try {
    overlay.focus({ preventScroll: true })
  } catch {
    overlay.focus()
  }
  const dataTransfer = new DataTransfer()
  if (!textOnly && payload.html) dataTransfer.setData('text/html', payload.html)
  if (payload.text) dataTransfer.setData('text/plain', payload.text)
  selectionCache.isPasteAction = true
  try {
    overlay.dispatchEvent(new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dataTransfer,
    }))
  } finally {
    selectionCache.isPasteAction = false
  }
  return true
}

// --- color logic moved to utils/excel-color.ts ---
export function ExcelEditor({ filePath, onReady, onDirty, onDirtyChange, onSaveSuccess, onRegisterSave, onRegisterPrint }: ExcelEditorProps) {
  const { language, t } = useTranslation()
  const setCurrentFile = useEditorStore((state) => state.setCurrentFile)
  const shellRef = useRef<HTMLDivElement>(null)
  const workbookRef = useRef<ExcelWorkbookHandle | null>(null)
  const savePathRef = useRef(filePath)
  const savedToTargetRef = useRef(false)
  // File stat captured at open/save; compared before overwriting to detect
  // an external modification (wps_04 F5).
  const baselineStatRef = useRef<FileBaselineStat | null>(null)
  const pendingConflictReloadRef = useRef<PendingConflictReload | null>(null)
  const [reloadToken, setReloadToken] = useState(0)
  const mountedWorkbookKeyRef = useRef<string | null>(null)
  const readyRef = useRef(false)
  const loadGenerationRef = useRef(0)
  const saveChainRef = useRef<Promise<void>>(Promise.resolve())
  const activeSaveCountRef = useRef(0)
  /** Ignore Fortune churn until the workbook has settled after open. */
  const suppressDirtyRef = useRef(true)
  /** Content fingerprint of the last saved / loaded workbook (not UI selection). */
  const baselineFingerprintRef = useRef('')
  const lastContentSnapshotRef = useRef<readonly Sheet[] | null>(null)
  const dirtyCheckTimerRef = useRef<number | null>(null)
  /** Tracks the 500ms post-mount baseline settle timer so it can be cancelled. */
  const baselineSettleTimerRef = useRef<number | null>(null)
  const dirtyReportedRef = useRef(false)
  /** Tracks whether a settle-window agent mutation armed documentBridge's one-shot echo. */
  const pendingAgentEchoRef = useRef(false)
  /** Tracks the 150ms agent-echo expiry timer during the settle window. */
  const pendingAgentEchoTimerRef = useRef<number | null>(null)
  const activeCellColorSyncRef = useRef<() => void>(() => {})
  const sheetsRef = useRef<Sheet[]>([])
  const onDirtyRef = useRef(onDirty)
  const onDirtyChangeRef = useRef(onDirtyChange)
  const onReadyRef = useRef(onReady)
  const onSaveSuccessRef = useRef(onSaveSuccess)
  const translationRef = useRef(t)
  const [loadedWorkbook, setLoadedWorkbook] = useState<LoadedExcelWorkbook | null>(null)
  const loadedWorkbookRef = useRef<LoadedExcelWorkbook | null>(null)
  loadedWorkbookRef.current = loadedWorkbook
  const targetIdentityRef = useRef({ filePath, reloadToken })
  targetIdentityRef.current = { filePath, reloadToken }
  const sheets = isLoadedExcelWorkbookCurrent(loadedWorkbook, filePath, reloadToken)
    ? loadedWorkbook.sheets
    : null
  const watchInitialEditsRef = useRef(true)
  const [loadError, setLoadError] = useState<AppError | null>(null)
  const [devicePixelRatio, setDevicePixelRatio] = useState(getCappedExcelDevicePixelRatio)
  const devicePixelRatioRef = useRef(devicePixelRatio)
  devicePixelRatioRef.current = devicePixelRatio
  const [unsupportedChartCount, setUnsupportedChartCount] = useState(0)
  const [unmodeledParts, setUnmodeledParts] = useState<XlsxUnmodeledPartsDetectionResult | null>(null)
  const [unmodeledPartsAtRisk, setUnmodeledPartsAtRisk] = useState(false)
  const [chartWarningDismissed, setChartWarningDismissed] = useState(false)
  const hasUnsupportedChartsRef = useRef(false)
  const unmodeledPartsRef = useRef<XlsxUnmodeledPartsDetectionResult | null>(null)
  const workbookMetadataRef = useRef<XlsxWorkbookMetadata | undefined>(undefined)
  const hasUnsupportedCharts = unsupportedChartCount > 0
  const hasUnmodeledParts = Boolean(unmodeledParts?.hasUnmodeledParts) || hasUnsupportedCharts

  const formatUnmodeledPartsSummary = useCallback((counts: XlsxUnmodeledPartCounts): string => {
    const items: string[] = []
    if (counts.pivotTables > 0) {
      items.push(t('excelEditor.unmodeledPartPivotTables', { count: counts.pivotTables }))
    }
    if (counts.tables > 0) {
      items.push(t('excelEditor.unmodeledPartTables', { count: counts.tables }))
    }
    if (counts.dynamicArrayMetadata > 0) {
      items.push(t('excelEditor.unmodeledPartDynamicArrays', { count: counts.dynamicArrayMetadata }))
    }
    if (counts.embeddedCharts > 0) {
      items.push(t('excelEditor.unmodeledPartEmbeddedCharts', { count: counts.embeddedCharts }))
    }
    if (counts.chartSheets > 0) {
      items.push(t('excelEditor.unmodeledPartChartSheets', { count: counts.chartSheets }))
    }
    if (counts.drawings > 0 && counts.embeddedCharts === 0) {
      items.push(t('excelEditor.unmodeledPartDrawings', { count: counts.drawings }))
    }
    return items.join(', ')
  }, [t])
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
  onDirtyChangeRef.current = onDirtyChange
  onReadyRef.current = onReady
  onSaveSuccessRef.current = onSaveSuccess
  translationRef.current = t

  const pendingCacheWriteCancelRef = useRef<(() => void) | null>(null)

  const cancelPendingDirtyCheck = useCallback(() => {
    if (dirtyCheckTimerRef.current === null) return
    window.clearTimeout(dirtyCheckTimerRef.current)
    dirtyCheckTimerRef.current = null
  }, [])

  const cancelPendingCacheWrite = useCallback(() => {
    const cancel = pendingCacheWriteCancelRef.current
    if (cancel === null) return
    pendingCacheWriteCancelRef.current = null
    cancel()
  }, [])

  useEffect(() => () => cancelPendingCacheWrite(), [cancelPendingCacheWrite])

  const scheduleDirtyCheck = useCallback(() => {
    cancelPendingDirtyCheck()

    const run = () => {
      dirtyCheckTimerRef.current = null
      const resizeState = shellRef.current?.dataset.excelLiveResize
      if (resizeState && resizeState !== 'idle' && !resizeState.startsWith('rejected:')) {
        dirtyCheckTimerRef.current = window.setTimeout(run, DIRTY_CHECK_SETTLE_MS)
        return
      }
      if (suppressDirtyRef.current) return

      const nextFingerprint = fingerprintExcelSheets(sheetsRef.current)
      const nextDirty = !(nextFingerprint === baselineFingerprintRef.current)
      if (nextDirty === dirtyReportedRef.current) return
      dirtyReportedRef.current = nextDirty
      if (onDirtyChangeRef.current) onDirtyChangeRef.current(nextDirty)
      else if (nextDirty) onDirtyRef.current()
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

  const readGuardState = useCallback((): ExcelGuardState => ({
    mountedWorkbookKey: mountedWorkbookKeyRef.current,
    ready: readyRef.current,
    suppressDirty: suppressDirtyRef.current,
    watchInitialEdits: watchInitialEditsRef.current,
    dirtyReported: dirtyReportedRef.current,
    pendingAgentEcho: pendingAgentEchoRef.current,
  }), [])

  const applyGuardState = useCallback((next: ExcelGuardState) => {
    mountedWorkbookKeyRef.current = next.mountedWorkbookKey
    readyRef.current = next.ready
    suppressDirtyRef.current = next.suppressDirty
    watchInitialEditsRef.current = next.watchInitialEdits
    dirtyReportedRef.current = next.dirtyReported
    pendingAgentEchoRef.current = next.pendingAgentEcho
  }, [])

  const cancelPendingAgentEcho = useCallback(() => {
    pendingAgentEchoRef.current = false
    if (pendingAgentEchoTimerRef.current === null) return
    window.clearTimeout(pendingAgentEchoTimerRef.current)
    pendingAgentEchoTimerRef.current = null
  }, [])

  const armPendingAgentEcho = useCallback(() => {
    if (pendingAgentEchoTimerRef.current !== null) {
      window.clearTimeout(pendingAgentEchoTimerRef.current)
    }
    pendingAgentEchoRef.current = true
    pendingAgentEchoTimerRef.current = window.setTimeout(() => {
      pendingAgentEchoTimerRef.current = null
      pendingAgentEchoRef.current = false
    }, EXCEL_AGENT_ECHO_TIMEOUT_MS)
  }, [])

  useEffect(() => () => cancelPendingAgentEcho(), [cancelPendingAgentEcho])

  const workbookLanguage = language === 'zh-CN'
    ? 'zh'
    : language === 'es' || language === 'ru'
      ? language
      : 'en'
  const workbookKey = buildExcelWorkbookKey(filePath, reloadToken, workbookLanguage)

  // Re-arm the settle guard when workbookKey changes (e.g. UI language switch)
  // without reloading from disk or discarding live unsaved sheets.
  useLayoutEffect(() => {
    return () => {
      const nextGuard = readGuardState()
      resetGuardForWorkbookKeyChange(nextGuard)
      applyGuardState(nextGuard)
      cancelPendingDirtyCheck()
      cancelBaselineSettle()
      cancelPendingAgentEcho()
    }
  }, [
    workbookKey,
    applyGuardState,
    cancelBaselineSettle,
    cancelPendingAgentEcho,
    cancelPendingDirtyCheck,
    readGuardState,
  ])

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
    loadedWorkbookRef.current = null
    setLoadedWorkbook(null)
    setLoadError(null)
    setUnsupportedChartCount(0)
    setUnmodeledParts(null)
    setUnmodeledPartsAtRisk(false)
    setChartWarningDismissed(false)
    hasUnsupportedChartsRef.current = false
    unmodeledPartsRef.current = null
    workbookMetadataRef.current = undefined
    savedToTargetRef.current = false
    workbookRef.current = null
    mountedWorkbookKeyRef.current = null
    const nextGuard = readGuardState()
    resetGuardForWorkbookKeyChange(nextGuard)
    applyGuardState(nextGuard)
    baselineFingerprintRef.current = ''
    lastContentSnapshotRef.current = null
    if (pendingConflictReloadRef.current?.filePath !== filePath) {
      cancelPendingConflictReload(pendingConflictReloadRef, {
        preserveFilePath: filePath,
        reason: 'Conflict reload cancelled due to file switch',
      })
      dirtyReportedRef.current = false
    }
    cancelPendingDirtyCheck()
    cancelPendingCacheWrite()
    cancelBaselineSettle()
    cancelPendingAgentEcho()
    baselineStatRef.current = null
    documentBridge.clear()
    // F4: CSV files save back to their own .csv path (CSV serializer below);
    // only formats this app cannot write (xls/ods/…) are promoted to .xlsx.
    const sourceExtension = getExtension(filePath)
    const abortController = new AbortController()
    savePathRef.current = resolveSavePathForSpreadsheet(filePath)

    async function load() {
      try {
        // On a cold miss, overlap `stat` and spreadsheet read IPCs in
        // parallel. When a cached workbook exists, `stat` first so a valid hit
        // skips reading and parsing the file completely.
        const mayHitCache = reloadToken === 0 && hasCachedWorkbookSheets(filePath)
        let openStat
        let prefetchedBuffer: ArrayBuffer | null = null
        const readBuffer = () => (
          sourceExtension === 'csv'
            ? readSpreadsheetBuffer(filePath)
            : readSpreadsheetTransferableBuffer(filePath)
        )
        if (mayHitCache) {
          openStat = await desktopApi.files.stat(filePath)
        } else {
          ;[openStat, prefetchedBuffer] = await Promise.all([
            desktopApi.files.stat(filePath),
            readBuffer(),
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
        let chartCount = 0
        let loadedUnmodeledParts: XlsxUnmodeledPartsDetectionResult | null = null
        let loadedWorkbookMetadata: XlsxWorkbookMetadata | undefined
        let deferredCachePayload: XlsxImportChunkedPayload | ArrayBuffer | null = null
        let importedCellCount = 0
        let shouldWriteCacheSynchronously = false
        if (cachedHit) {
          prefetchedBuffer = null
          loaded = cachedHit.sheets
          provisionalFingerprint = cachedHit.fingerprint ?? fingerprintExcelSheets(loaded)
          chartCount = cachedHit.unsupportedChartCount ?? (cachedHit.hasUnsupportedCharts ? 1 : 0)
          loadedUnmodeledParts = cachedHit.unmodeledParts ?? null
          loadedWorkbookMetadata = cachedHit.workbookMetadata
        } else {
          let buffer: ArrayBuffer | null = prefetchedBuffer ?? await readBuffer()
          prefetchedBuffer = null
          if (cancelled) {
            buffer = null
            return
          }
          try {
            if (sourceExtension === 'csv') {
              loaded = csvBufferToSheets(buffer)
              provisionalFingerprint = fingerprintExcelSheets(loaded)
              shouldWriteCacheSynchronously = true
            } else {
              const imported = await importXlsxWorkbook(buffer, {
                transfer: true,
                signal: abortController.signal,
              })
              loaded = imported.sheets
              provisionalFingerprint = imported.provisionalFingerprint
              importedCellCount = imported.cellCount
              chartCount = imported.unsupportedChartCount
              loadedUnmodeledParts = imported.hasUnmodeledParts
                ? {
                    hasUnsupportedCharts: imported.hasUnsupportedCharts,
                    unsupportedChartCount: imported.unsupportedChartCount,
                    hasUnmodeledParts: imported.hasUnmodeledParts,
                    unmodeledPartCount: imported.unmodeledPartCount,
                    counts: imported.counts,
                  }
                : null
              loadedWorkbookMetadata = imported.workbookMetadata
              if (imported.serializedChunkPayload) {
                deferredCachePayload = imported.serializedChunkPayload
              } else if (imported.serializedPayloadBuffer) {
                deferredCachePayload = imported.serializedPayloadBuffer
              } else {
                shouldWriteCacheSynchronously = true
              }
            }
          } finally {
            buffer = null
          }
          // The parse await can span a file switch; discard a stale result so it
          // cannot overwrite the newly requested workbook / baseline / state.
          if (cancelled) {
            if (deferredCachePayload !== null && isXlsxImportChunkedPayload(deferredCachePayload)) {
              deferredCachePayload.cellChunks.length = 0
            }
            deferredCachePayload = null
            return
          }
          if (openStat.exists && shouldWriteCacheSynchronously) {
            setCachedWorkbookSheets(filePath, openStat, loaded, provisionalFingerprint, {
              hasUnsupportedCharts: chartCount > 0,
              unsupportedChartCount: chartCount,
              unmodeledParts: loadedUnmodeledParts ?? undefined,
              workbookMetadata: loadedWorkbookMetadata,
            })
          }
        }
        hasUnsupportedChartsRef.current = chartCount > 0
        unmodeledPartsRef.current = loadedUnmodeledParts
        workbookMetadataRef.current = loadedWorkbookMetadata
        setUnsupportedChartCount(chartCount)
        setUnmodeledParts(loadedUnmodeledParts)
        const initialAssessment = evaluatePreservedPartsForExport(
          loaded,
          loadedWorkbookMetadata,
          loadedUnmodeledParts ?? undefined,
        )
        setUnmodeledPartsAtRisk(
          initialAssessment.hasUnmodeledParts && !initialAssessment.canPreserveLosslessly,
        )
        sheetsRef.current = loaded
        lastContentSnapshotRef.current = loaded
        // Provisional baseline until Fortune expands the model after mount.
        baselineFingerprintRef.current = provisionalFingerprint
        const nextWorkbook: LoadedExcelWorkbook = {
          path: filePath,
          reloadToken,
          sheets: loaded,
        }
        loadedWorkbookRef.current = nextWorkbook
        setLoadedWorkbook(nextWorkbook)

        if (openStat.exists && deferredCachePayload !== null) {
          if (!canWorkbookCellCountFitInCache(importedCellCount)) {
            if (isXlsxImportChunkedPayload(deferredCachePayload)) {
              deferredCachePayload.cellChunks.length = 0
            }
            deferredCachePayload = null
            invalidateCachedWorkbookSheets(filePath)
          } else {
            let payloadForCache: XlsxImportChunkedPayload | ArrayBuffer | null = deferredCachePayload
            deferredCachePayload = null
            const cacheStat = openStat
            const cacheFingerprint = provisionalFingerprint
            const cacheChartCount = chartCount
            const cacheUnmodeledParts = loadedUnmodeledParts
            const cachePreservedParts = loadedWorkbookMetadata?.preservedParts
            const cacheAbortController = new AbortController()
            const releasePendingPayload = (): void => {
              if (payloadForCache !== null && isXlsxImportChunkedPayload(payloadForCache)) {
                payloadForCache.cellChunks.length = 0
              }
              payloadForCache = null
            }
            const clearCancelRefIfCurrent = (cancelHandle: () => void): void => {
              if (pendingCacheWriteCancelRef.current === cancelHandle) {
                pendingCacheWriteCancelRef.current = null
              }
            }
            const finalizeCacheWrite = (decoded: XlsxImportSerializedPayload): void => {
              if (cancelled || cacheAbortController.signal.aborted) {
                return
              }
              const cacheMeta = cachePreservedParts
                ? { ...(decoded.workbookMetadata ?? {}), preservedParts: cachePreservedParts }
                : decoded.workbookMetadata
              if (cacheMeta) {
                attachWorkbookMetadataToSheets(decoded.sheets, cacheMeta)
              }
              setCachedWorkbookSheets(
                filePath,
                cacheStat,
                decoded.sheets,
                cacheFingerprint,
                {
                  hasUnsupportedCharts: cacheChartCount > 0,
                  unsupportedChartCount: cacheChartCount,
                  unmodeledParts: cacheUnmodeledParts ?? undefined,
                  workbookMetadata: cacheMeta,
                },
                { skipClone: true },
              )
            }
            let cancelThisCacheWrite = (): void => {}
            const cancelScheduled = scheduleDeferredWorkbookCacheWrite(
              () => {
                const snapshotPayload = payloadForCache
                payloadForCache = null
                if (cancelled || cacheAbortController.signal.aborted || snapshotPayload === null) {
                  if (snapshotPayload !== null && isXlsxImportChunkedPayload(snapshotPayload)) {
                    snapshotPayload.cellChunks.length = 0
                  }
                  clearCancelRefIfCurrent(cancelThisCacheWrite)
                  return
                }
                if (isXlsxImportChunkedPayload(snapshotPayload)) {
                  void decodeXlsxImportChunkedPayloadAsync(snapshotPayload, {
                    signal: cacheAbortController.signal,
                    sliceBudgetMs: 8,
                  })
                    .then((decoded) => {
                      finalizeCacheWrite(decoded)
                    })
                    .catch((cacheError: unknown) => {
                      if (!isXlsxImportAbortError(cacheError)) {
                        console.warn('[ExcelEditor] Deferred workbook cache write failed:', cacheError)
                      }
                    })
                    .finally(() => {
                      snapshotPayload.cellChunks.length = 0
                      clearCancelRefIfCurrent(cancelThisCacheWrite)
                    })
                  return
                }
                try {
                  const decoded = decodeXlsxImportPayload(snapshotPayload)
                  finalizeCacheWrite(decoded)
                } catch (cacheError) {
                  console.warn('[ExcelEditor] Deferred workbook cache write failed:', cacheError)
                } finally {
                  clearCancelRefIfCurrent(cancelThisCacheWrite)
                }
              },
              () => {
                releasePendingPayload()
              },
            )
            cancelThisCacheWrite = () => {
              cacheAbortController.abort()
              cancelScheduled()
              releasePendingPayload()
            }
            pendingCacheWriteCancelRef.current = cancelThisCacheWrite
          }
        }
      } catch (err) {
        if (!cancelled) {
          console.error('[ExcelEditor] 加载错误:', err)
          rejectPendingConflictReload(pendingConflictReloadRef, filePath, err)
          setLoadError(AppError.from(err))
        }
      }
    }

    load()
    return () => {
      cancelled = true
      abortController.abort()
      cancelPendingCacheWrite()
      loadGenerationRef.current += 1
      loadedWorkbookRef.current = null
      sheetsRef.current = []
      lastContentSnapshotRef.current = null
      workbookMetadataRef.current = undefined
      documentBridge.clear()
    }
  }, [applyGuardState, cancelBaselineSettle, cancelPendingAgentEcho, cancelPendingCacheWrite, cancelPendingDirtyCheck, filePath, readGuardState, reloadToken])

  const commitActiveCellEdit = useCallback(async (isCurrent: () => boolean): Promise<void> => {
    const api = workbookRef.current
    const shell = shellRef.current
    const { cellInput, fxInput, isFxInputFocused } = getActiveExcelEditInputs(shell)
    const isEditing = Boolean(api?.isEditingCell?.()) || isFxInputFocused
    if (!api || !isEditing) return

    const activeInput = isFxInputFocused ? fxInput : (cellInput ?? fxInput)
    if (isExcelImeComposingNow(activeInput)) {
      // Never forcibly interrupt an active Chinese/CJK IME composition session.
      const readyToCommit = await waitForExcelImeCompositionEnd(activeInput, isCurrent)
      if (!readyToCommit || !isCurrent()) {
        throw new Error(t('errors.cancelled'))
      }
    }

    const liveApi = workbookRef.current
    const liveShell = shellRef.current
    const liveInputs = getActiveExcelEditInputs(liveShell)
    const stillEditing = Boolean(liveApi?.isEditingCell?.()) || liveInputs.isFxInputFocused
    if (!liveApi || !stillEditing) return

    const hasChange = hasUncommittedExcelCellEdit(liveShell, liveApi)
    const rawSelection = liveApi.getSelection?.()
    const activeInputForCommit = liveInputs.isFxInputFocused
      ? (liveInputs.fxInput ?? liveInputs.cellInput)
      : (liveInputs.cellInput ?? liveInputs.fxInput)
    const pendingTextForFallback = activeInputForCommit
      ? normalizeCellInputText(activeInputForCommit.innerText ?? activeInputForCommit.textContent ?? '')
      : null

    try {
      if (!hasChange) {
        // Cancel no-op cell edits cleanly so undo history is not polluted.
        const escapeTarget = liveInputs.isFxInputFocused
          ? (liveInputs.fxInput ?? liveInputs.cellInput)
          : (liveInputs.cellInput ?? liveInputs.fxInput)
        if (escapeTarget) {
          runWithoutGlobalOfficeShortcuts(() => {
            escapeTarget.dispatchEvent(new KeyboardEvent('keydown', {
              key: 'Escape',
              code: 'Escape',
              keyCode: 27,
              which: 27,
              bubbles: true,
              cancelable: true,
            }))
          })
        }
      } else {
        // Dispatch Enter on fxInput when editing in the formula bar, or on
        // .fortune-container to invoke Workbook's handleGlobalEnter directly
        // without being intercepted by an open formula autocomplete dropdown.
        const commitTarget = liveInputs.isFxInputFocused && liveInputs.fxInput
          ? liveInputs.fxInput
          : (liveShell?.querySelector<HTMLElement>('.fortune-container')
            ?? liveInputs.cellInput
            ?? liveInputs.fxInput)
        if (commitTarget) {
          runWithoutGlobalOfficeShortcuts(() => {
            commitTarget.dispatchEvent(new KeyboardEvent('keydown', {
              key: 'Enter',
              code: 'Enter',
              keyCode: 13,
              which: 13,
              bubbles: true,
              cancelable: true,
            }))
          })
        }
      }
    } catch {
      // Never let a transient FortuneSheet commit error abort saving.
    }

    // Wait for React to commit FortuneSheet's updated context so isEditingCell()
    // flips to false and getAllSheets() reflects the committed cell value.
    await Promise.resolve()
    for (let frame = 0; frame < EXCEL_CELL_EDIT_COMMIT_MAX_FRAMES; frame += 1) {
      if (!isCurrent()) return
      if (!workbookRef.current?.isEditingCell?.()) break
      await waitForAnimationFrame()
    }

    // If a capture-phase modal listener (e.g. SaveConfirmDialog) swallowed the
    // synthetic Enter keydown while still editing, commit directly via FortuneSheet's
    // setCellValue API so the uncommitted text is guaranteed to be serialized.
    if (
      hasChange
      && isCurrent()
      && workbookRef.current?.isEditingCell?.()
      && pendingTextForFallback !== null
      && typeof workbookRef.current?.setCellValue === 'function'
    ) {
      const firstRaw = Array.isArray(rawSelection)
        ? rawSelection[0] as { row?: number[]; column?: number[]; row_focus?: number; column_focus?: number } | undefined
        : undefined
      const row = firstRaw?.row_focus ?? firstRaw?.row?.[0]
      const col = firstRaw?.column_focus ?? firstRaw?.column?.[0]
      if (typeof row === 'number' && typeof col === 'number') {
        try {
          workbookRef.current.setCellValue(row, col, pendingTextForFallback)
          await Promise.resolve()
          await waitForAnimationFrame()
        } catch {
          // Best-effort fallback commit.
        }
      }
    }
  }, [t])

  const saveWorkbook = useCallback((mode: 'save' | 'save-as') => {
    const generation = loadGenerationRef.current
    const isCurrent = () => loadGenerationRef.current === generation
      && useEditorStore.getState().currentFile === filePath
    const save = saveChainRef.current.then(async () => {
      activeSaveCountRef.current += 1
      try {
        // A keyboard save can reach this callback while loading or after a
        // failed parse. Never serialize an empty or previous document then.
        if (!isCurrent() || !readyRef.current || !workbookRef.current) {
          throw new Error(t('excelEditor.cannotLoadGeneric'))
        }
        let decision: 'proceed' | 'reload' | 'save-as' = mode === 'save-as' ? 'save-as' : 'proceed'
        if (mode === 'save' && desktopApi.files.getGrantId(filePath)) {
          decision = await checkSaveConflict({
            filePath,
            baseline: baselineStatRef.current,
            stat: (path) => desktopApi.files.stat(path),
            confirm: (message) => confirmDialog(message),
            conflictMessage: t('appShell.externalSaveConflict'),
          })
        }
        if (!isCurrent()) throw new Error(t('errors.cancelled'))
        if (decision === 'reload') {
          const pendingReload = beginPendingConflictReload(pendingConflictReloadRef, filePath)
          cancelPendingDirtyCheck()
          setReloadToken((value) => value + 1)
          await pendingReload.promise
          return
        }

        // Commit any active cell edit before Save As / confirmation dialogs so
        // cancelling Save As still preserves the committed cell value and dirty state.
        await commitActiveCellEdit(isCurrent)
        if (!isCurrent()) throw new Error(t('errors.cancelled'))

        let target = savePathRef.current
        const isLegacySource = !savedToTargetRef.current && isLegacySpreadsheetFile(filePath)
        // Legacy .xls/.ods sources route through Save As on first promotion so a
        // folder grant never silently overwrites an existing sibling .xlsx file.
        if (
          decision === 'save-as'
          || !desktopApi.files.getGrantId(target)
          || (isLegacySource && target === resolveSavePathForSpreadsheet(filePath))
        ) {
          const defaultName = target.split(/[/\\]/).pop() || 'workbook.xlsx'
          const selected = await selectGuardedSaveAsPath(defaultName, filePath)
          if (!selected || !isCurrent()) throw new Error(t('errors.cancelled'))
          target = selected
        }
        const overwritesOriginal = normalizeWorkbookCacheKey(target) === normalizeWorkbookCacheKey(filePath)
        // Re-verify active cell edit commit right before snapshotting in case an
        // edit became active while confirmation dialogs were open.
        await commitActiveCellEdit(isCurrent)
        if (!isCurrent()) {
          throw new Error(t('errors.cancelled'))
        }
        // Snapshot after target selection. Edits to the same tab while serializing
        // or writing must remain dirty instead of being mistaken for saved.
        const snapshot = workbookRef.current?.getAllSheets()
        if (!snapshot?.length) {
          throw new Error(t('excelEditor.cannotLoadGeneric'))
        }
        const isCsvTarget = getExtension(target) === 'csv'
        const preservationAssessment = evaluatePreservedPartsForExport(
          snapshot,
          workbookMetadataRef.current,
          unmodeledPartsRef.current ?? undefined,
        )
        const hasLegacyUntrackedCharts = hasUnsupportedChartsRef.current && !preservationAssessment.hasUnmodeledParts
        const needsUnmodeledPartsConfirm = (
          preservationAssessment.hasUnmodeledParts
          && (isCsvTarget || !preservationAssessment.canPreserveLosslessly)
        ) || hasLegacyUntrackedCharts
        if (needsUnmodeledPartsConfirm) {
          const countsForConfirm = isCsvTarget && unmodeledPartsRef.current
            ? unmodeledPartsRef.current.counts
            : preservationAssessment.atRiskCounts
          const partsSummary = formatUnmodeledPartsSummary(countsForConfirm)
          const confirmMessage = partsSummary
            ? t('excelEditor.unmodeledPartsSaveConfirm', { parts: partsSummary })
            : t('excelEditor.unsupportedChartsSaveConfirm')
          const confirmed = await confirmDialog(confirmMessage)
          if (!confirmed || !isCurrent()) {
            throw new Error(t('errors.cancelled'))
          }
        }
        if (isCsvTarget && snapshot.length > 1) {
          const confirmed = await confirmDialog(t('excelEditor.csvMultiSheetSaveConfirm'))
          if (!confirmed || !isCurrent()) {
            throw new Error(t('errors.cancelled'))
          }
        }
        const writtenFingerprint = fingerprintExcelSheets(snapshot)
        let buffer: ArrayBuffer | null = isCsvTarget
          ? sheetsToCsvBuffer(snapshot)
          : await exportSheetsToXlsxBuffer(
              snapshot,
              workbookMetadataRef.current
                ? {
                    workbookMetadata: workbookMetadataRef.current,
                    allowDegradedPreservation: !preservationAssessment.canPreserveLosslessly,
                  }
                : undefined,
            )
        if (!isCurrent()) {
          buffer = null
          throw new Error(t('errors.cancelled'))
        }
        let wroteTarget = target
        let overwritesOriginalTarget = overwritesOriginal
        const expectedBaseline = mode === 'save' && overwritesOriginal
          ? toSaveBaseline(baselineStatRef.current)
          : undefined
        try {
          try {
            await saveFileBuffer(wroteTarget, buffer, expectedBaseline ? { expectedBaseline } : undefined)
          } catch (error) {
            if (!isFileConflictError(error) || mode !== 'save' || !overwritesOriginal) {
              throw error
            }
            const choice = await resolveFileConflictChoice({
              fileName: wroteTarget.split(/[/\\]/).pop() || wroteTarget,
              filePath: wroteTarget,
              confirm: (message) => confirmDialog(message),
              conflictMessage: t('appShell.externalSaveConflict'),
            })
            if (!isCurrent()) {
              throw new Error(t('errors.cancelled'))
            }
            if (choice === 'overwrite') {
              await saveFileBuffer(wroteTarget, buffer, { forceOverwrite: true })
            } else if (choice === 'reload') {
              const pendingReload = beginPendingConflictReload(pendingConflictReloadRef, filePath)
              cancelPendingDirtyCheck()
              setReloadToken((value) => value + 1)
              await pendingReload.promise
              return
            } else if (choice === 'save-as') {
              const defaultName = wroteTarget.split(/[/\\]/).pop() || 'workbook.xlsx'
              const selected = await selectGuardedSaveAsPath(defaultName, filePath)
              if (!selected || !isCurrent()) {
                throw new Error(t('errors.cancelled'))
              }
              wroteTarget = selected
              overwritesOriginalTarget = normalizeWorkbookCacheKey(wroteTarget) === normalizeWorkbookCacheKey(filePath)
              await saveFileBuffer(wroteTarget, buffer)
            } else {
              throw new Error(t('errors.cancelled'))
            }
          }
        } finally {
          buffer = null
        }
        target = wroteTarget
        cancelPendingCacheWrite()
        invalidateCachedWorkbookSheets(filePath)
        if (target !== filePath) {
          invalidateCachedWorkbookSheets(target)
        }
        if (!isCurrent()) {
          throw new Error(t('errors.cancelled'))
        }
        if (overwritesOriginalTarget && (!preservationAssessment.canPreserveLosslessly || isCsvTarget)) {
          hasUnsupportedChartsRef.current = false
          unmodeledPartsRef.current = null
          setUnsupportedChartCount(0)
          setUnmodeledParts(null)
          setUnmodeledPartsAtRisk(false)
        }
        const previousBaselineStat = baselineStatRef.current
        try {
          const stat = await desktopApi.files.stat(target)
          if (!isCurrent()) throw new Error(t('errors.cancelled'))
          baselineStatRef.current = stat.exists ? stat : null
        } catch (statError) {
          if (!isCurrent()) throw statError
          baselineStatRef.current = null
          // A transient post-save stat failure must not reject a completed write.
        }
        const latest = workbookRef.current?.getAllSheets()
        const changed = !latest
          || (!excelSheetsShareContentReferences(snapshot, latest)
            && fingerprintExcelSheets(latest) !== writtenFingerprint)
        cancelPendingDirtyCheck()
        dirtyReportedRef.current = changed
        if (changed) {
          if (target !== filePath) {
            baselineStatRef.current = previousBaselineStat
          } else {
            baselineFingerprintRef.current = writtenFingerprint
          }
          onDirtyRef.current()
          return
        }
        baselineFingerprintRef.current = writtenFingerprint
        if (!overwritesOriginalTarget) {
          savePathRef.current = target
          savedToTargetRef.current = true
          onSaveSuccess(target)
          setCurrentFile(target)
          return
        }
        onSaveSuccess(target)
      } finally {
        activeSaveCountRef.current = Math.max(0, activeSaveCountRef.current - 1)
      }
    })
    // Failure belongs to the individual caller and must not block the next save.
    saveChainRef.current = save.catch(() => undefined)
    return save
  }, [cancelPendingCacheWrite, cancelPendingDirtyCheck, commitActiveCellEdit, filePath, formatUnmodeledPartsSummary, onSaveSuccess, setCurrentFile, t])

  useEffect(() => {
    onRegisterSave(() => saveWorkbook('save'))
    return () => onRegisterSave(null)
  }, [onRegisterSave, saveWorkbook])

  useEffect(() => registerActiveEditorCommands({
    ownsNonEditableDocument: true,
    saveAs: () => saveWorkbook('save-as').catch((error: unknown) => {
      if (isSaveCancelledError(error, t('errors.cancelled'))) {
        return
      }
      throw error
    }),
    undo: () => {
      const api = workbookRef.current
      if (!api || !readyRef.current) return false
      if (isNonCanvasExcelEditableFocused(shellRef.current, api)) return false
      api.handleUndo()
      return true
    },
    redo: () => {
      const api = workbookRef.current
      if (!api || !readyRef.current) return false
      if (isNonCanvasExcelEditableFocused(shellRef.current, api)) return false
      api.handleRedo()
      return true
    },
    selectAll: () => {
      const api = workbookRef.current
      if (!api || !readyRef.current) return false
      if (isNonCanvasExcelEditableFocused(shellRef.current, api)) return false
      if (dispatchExcelOverlayKeyChord(shellRef.current, 'a', 'KeyA')) return true
      const activeSheet = api.getSheet?.()
      const rows = activeSheet?.data?.length ?? 0
      const cols = activeSheet?.data?.[0]?.length ?? 0
      if (rows > 0 && cols > 0 && typeof api.setSelection === 'function') {
        api.setSelection([{ row: [0, rows - 1], column: [0, cols - 1] }])
        return true
      }
      return false
    },
    copy: () => {
      const api = workbookRef.current
      if (!api || !readyRef.current) return false
      if (isNonCanvasExcelEditableFocused(shellRef.current, api)) return false
      return dispatchExcelOverlayKeyChord(shellRef.current, 'c', 'KeyC')
    },
    cut: () => {
      const api = workbookRef.current
      if (!api || !readyRef.current) return false
      if (isNonCanvasExcelEditableFocused(shellRef.current, api)) return false
      return dispatchExcelOverlayKeyChord(shellRef.current, 'x', 'KeyX')
    },
    paste: (invocation) => {
      const api = workbookRef.current
      if (!api || !readyRef.current) return false
      if (isNonCanvasExcelEditableFocused(shellRef.current, api)) return false
      const overlay = shellRef.current?.querySelector<HTMLElement>('.fortune-sheet-overlay')
      if (!overlay) return false
      return (async () => {
        const payload = await readExcelClipboardForPaste()
        if (!payload) {
          showPasteHint(invocation?.pasteHint ?? 'Press Ctrl+V to paste')
          return
        }
        if (!payload.html && !payload.text) {
          if (payload.hasImage) {
            showPasteHint(EXCEL_IMAGE_PASTE_UNSUPPORTED_HINT)
          }
          return
        }
        if (!dispatchExcelSyntheticPaste(overlay, payload, false)) {
          showPasteHint(invocation?.pasteHint ?? 'Press Ctrl+V to paste')
        }
      })()
    },
    pasteTextOnly: (invocation) => {
      const api = workbookRef.current
      if (!api || !readyRef.current) return false
      if (isNonCanvasExcelEditableFocused(shellRef.current, api)) return false
      const overlay = shellRef.current?.querySelector<HTMLElement>('.fortune-sheet-overlay')
      if (!overlay) return false
      return (async () => {
        const payload = await readExcelClipboardForPaste({ textOnly: true })
        if (!payload) {
          showPasteHint(invocation?.pasteHint ?? 'Press Ctrl+V to paste')
          return
        }
        if (!payload.text) {
          if (payload.hasImage) {
            showPasteHint(EXCEL_IMAGE_PASTE_UNSUPPORTED_HINT)
          }
          return
        }
        if (!dispatchExcelSyntheticPaste(overlay, payload, true)) {
          showPasteHint(invocation?.pasteHint ?? 'Press Ctrl+V to paste')
        }
      })()
    },
  }), [saveWorkbook, t])

  useEffect(() => {
    if (!sheets) {
      onRegisterPrint?.(null)
      return
    }
    let disposed = false
    let activeController: ExcelPrintController | null = null
    let pendingController: Promise<ExcelPrintController | null> | null = null

    const getActiveSheet = () => {
      try {
        const active = workbookRef.current?.getSheet?.()
        if (active) {
          return active
        }
      } catch {
        // Fall back to the latest sheet snapshot if Fortune Sheet is mid-transition.
      }
      const liveSheets = workbookRef.current?.getAllSheets?.() ?? sheetsRef.current
      if (!liveSheets?.length) {
        return null
      }
      return liveSheets.find((sheet) => sheet.status === 1) ?? liveSheets[0] ?? null
    }

    const ensurePrintController = (): Promise<ExcelPrintController | null> => {
      if (disposed) {
        return Promise.resolve(null)
      }
      if (activeController !== null) {
        return Promise.resolve(activeController)
      }
      if (pendingController !== null) {
        return pendingController
      }
      const loading = loadExcelPrint()
        .then(({ createExcelPrintController }) => {
          if (disposed) {
            return null
          }
          const created = createExcelPrintController({ getActiveSheet })
          activeController = created
          return created
        })
        .catch((error: unknown) => {
          if (pendingController === loading) {
            pendingController = null
          }
          throw error
        })
      pendingController = loading
      return loading
    }

    const controller = {
      triggerPrint: () => {
        void ensurePrintController()
          .then((resolved) => {
            if (!disposed && resolved !== null) {
              resolved.triggerPrint()
            }
          })
          .catch((error: unknown) => {
            console.error('[ExcelEditor] 加载打印模块失败:', error)
          })
      },
      dispose: () => {
        disposed = true
        pendingController = null
        activeController?.dispose()
        activeController = null
      },
    }

    onRegisterPrint?.(controller.triggerPrint)
    return () => {
      onRegisterPrint?.(null)
      controller.dispose()
    }
  }, [onRegisterPrint, sheets])

  useEffect(() => registerDocumentDirtyProbe(filePath, () => {
    if (hasUncommittedExcelCellEdit(shellRef.current, workbookRef.current)) return true
    const current = workbookRef.current?.getAllSheets() ?? sheetsRef.current
    if (suppressDirtyRef.current) {
      if (!dirtyReportedRef.current) return false
      if (!current?.length) return true
      return fingerprintExcelSheets(current) !== baselineFingerprintRef.current
    }
    const nextDirty = Boolean(current?.length && fingerprintExcelSheets(current) !== baselineFingerprintRef.current)
    if (nextDirty !== dirtyReportedRef.current) {
      dirtyReportedRef.current = nextDirty
      if (onDirtyChangeRef.current) onDirtyChangeRef.current(nextDirty)
      else if (nextDirty) onDirtyRef.current()
    }
    return nextDirty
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

  const syncExcelDpr = useCallback((overrideScaleFactor?: number) => {
    const nextDpr = getCappedExcelDevicePixelRatio(overrideScaleFactor)
    if (Math.abs(devicePixelRatioRef.current - nextDpr) > 0.001) {
      devicePixelRatioRef.current = nextDpr
      setDevicePixelRatio(nextDpr)
      return
    }
    const api = workbookRef.current
    if (api?.syncViewportSize) {
      api.syncViewportSize(false)
    }
  }, [])

  useEffect(() => {
    const shell = shellRef.current
    if (!shell || !sheets || !fontLibraryReady) {
      return
    }
    return registerExcelRenderingShell(shell, syncExcelDpr)
  }, [sheets, fontLibraryReady, syncExcelDpr])

  useEffect(() => {
    const shell = shellRef.current
    if (!shell || !sheets || !fontLibraryReady) return
    return attachExcelToolbarPopupBoundary(shell)
  }, [sheets, fontLibraryReady])

  useEffect(() => {
    const shell = shellRef.current
    if (!shell || !sheets || !fontLibraryReady) return

    const handleExcelShortcutKeyDown = (event: KeyboardEvent) => {
      const api = workbookRef.current
      if (!api?.runToolbarCommand) return
      if (shouldIgnoreExcelShortcutEvent(shell, event, api.isEditingCell?.())) return
      const command = resolveExcelShortcutCommand(event)
      if (!command) return
      if (!api.runToolbarCommand(command)) return
      event.preventDefault()
      event.stopPropagation()
    }

    shell.addEventListener('keydown', handleExcelShortcutKeyDown, true)
    return () => {
      shell.removeEventListener('keydown', handleExcelShortcutKeyDown, true)
    }
  }, [sheets, fontLibraryReady])

  useEffect(() => {
    const shell = shellRef.current
    if (!shell || !sheets || !fontLibraryReady) {
      return
    }

    const handleExcelPaste = (event: ClipboardEvent) => {
      const api = workbookRef.current
      if (!api || !readyRef.current) {
        return
      }
      if (isNonCanvasExcelEditableFocused(shell, api)) {
        return
      }
      if (isImageOnlyClipboardData(event.clipboardData)) {
        event.preventDefault()
        showPasteHint(EXCEL_IMAGE_PASTE_UNSUPPORTED_HINT)
      }
    }

    shell.addEventListener('paste', handleExcelPaste, true)
    return () => {
      shell.removeEventListener('paste', handleExcelPaste, true)
    }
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
    const targetIdentity = targetIdentityRef.current
    if (
      !isSamePath(targetIdentity.filePath, filePath)
      || targetIdentity.reloadToken !== reloadToken
      || !isLoadedExcelWorkbookCurrent(loadedWorkbookRef.current, filePath, reloadToken)
    ) {
      return
    }
    sheetsRef.current = data
    if (workbookMetadataRef.current?.preservedParts) {
      const liveAssessment = evaluatePreservedPartsForExport(
        data,
        workbookMetadataRef.current,
        unmodeledPartsRef.current ?? undefined,
      )
      setUnmodeledPartsAtRisk(
        liveAssessment.hasUnmodeledParts && !liveAssessment.canPreserveLosslessly,
      )
    }
    activeCellColorSyncRef.current()
    const contentReferencesUnchanged = excelSheetsShareContentReferences(
      lastContentSnapshotRef.current,
      data,
    )
    lastContentSnapshotRef.current = data
    if (suppressDirtyRef.current) {
      const nextGuard = readGuardState()
      const settleDecision = evaluateExcelChangeForBridge(nextGuard, {
        contentReferencesUnchanged,
        isAgentMutating: documentBridge.isAgentMutating(),
      })
      applyGuardState(nextGuard)
      if (settleDecision.consumedPendingEcho) {
        cancelPendingAgentEcho()
        documentBridge.markUserEdit()
      }
      return
    }
    if (!contentReferencesUnchanged && !documentBridge.isAgentMutating()) {
      // Notify the AI document bridge of genuine user content edits so
      // concurrent agent writes detect revision conflicts on spreadsheets.
      documentBridge.markUserEdit()
    }
    if (contentReferencesUnchanged && dirtyCheckTimerRef.current === null) return
    scheduleDirtyCheck()
  }, [applyGuardState, cancelPendingAgentEcho, filePath, readGuardState, reloadToken, scheduleDirtyCheck])

  const shouldWatchInitialOperations = useCallback(
    () => watchInitialEditsRef.current && suppressDirtyRef.current,
    [],
  )

  const handleInitialOperations = useCallback((operations: Op[]) => {
    if (!watchInitialEditsRef.current || !suppressDirtyRef.current) return
    if (!isLoadedExcelWorkbookCurrent(
      loadedWorkbookRef.current,
      targetIdentityRef.current.filePath,
      targetIdentityRef.current.reloadToken,
    )) return
    // Fortune uses noHistory for workbook hydration. Regular keyboard/paste/
    // toolbar transactions report real content patches, not selection alone.
    if (!operations.some(({ id, path, op }) =>
      (Boolean(id) && path.length > 0 && INITIAL_CONTENT_ROOT_PATHS.has(String(path[0])))
      || INITIAL_CONTENT_OPS.has(op),
    )) return

    const nextGuard = readGuardState()
    const echoDecision = evaluateInitialOperationsForBridge(nextGuard, {
      isAgentMutating: documentBridge.isAgentMutating(),
    })
    applyGuardState(nextGuard)
    if (echoDecision.consumedPendingEcho) {
      cancelPendingAgentEcho()
      documentBridge.markUserEdit()
    }
    if (!documentBridge.isAgentMutating()) {
      documentBridge.markUserEdit()
    }
    if (!dirtyReportedRef.current) {
      // The engine emits operations inside its state updater. Keep the close
      // probe authoritative immediately, but notify the shell after the updater
      // returns instead of updating a separate React component from render.
      dirtyReportedRef.current = true
      const generation = loadGenerationRef.current
      queueMicrotask(() => {
        if (loadGenerationRef.current === generation && dirtyReportedRef.current) onDirtyRef.current()
      })
    }
  }, [applyGuardState, cancelPendingAgentEcho, readGuardState])

  const handleWorkbookRef = useCallback((api: WorkbookInstance | null) => {
    workbookRef.current = api
    if (!api) return
    if (!isLoadedExcelWorkbookCurrent(loadedWorkbookRef.current, filePath, reloadToken)) {
      workbookRef.current = null
      return
    }
    documentBridge.setExcel(api, filePath)
    const nextGuard = readGuardState()
    if (!attachWorkbookForKey(nextGuard, workbookKey)) return
    applyGuardState(nextGuard)
    cancelPendingDirtyCheck()
    cancelPendingAgentEcho()
    resolvePendingConflictReload(pendingConflictReloadRef, filePath, () => {
      dirtyReportedRef.current = false
      onSaveSuccessRef.current()
    })
    // Wait for Fortune's post-mount normalization, then lock the clean baseline.
    // (Single rAF was too short — click/selection still looked "dirty".)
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
      // Preserve the imported baseline if a real edit already arrived. If that
      // early edit was undone during settle, re-check against the baseline now.
      if (!dirtyReportedRef.current) baselineFingerprintRef.current = fingerprintExcelSheets(snapshot)
      const settledGuard = readGuardState()
      completeWorkbookSettle(settledGuard)
      applyGuardState(settledGuard)
      watchInitialEditsRef.current = false
      cancelPendingAgentEcho()
      if (dirtyReportedRef.current) scheduleDirtyCheck()
    }, EXCEL_SETTLE_WINDOW_MS)
    onReadyRef.current()
  }, [
    applyGuardState,
    cancelBaselineSettle,
    cancelPendingAgentEcho,
    cancelPendingDirtyCheck,
    filePath,
    readGuardState,
    reloadToken,
    workbookKey,
  ])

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
    let mql: MediaQueryList | null = null
    let disposed = false

    const handleMediaChange = () => {
      updateDprAndRedraw()
    }

    const attach = () => {
      if (disposed || typeof window.matchMedia !== 'function') {
        return
      }
      if (mql) {
        mql.removeEventListener('change', handleMediaChange)
      }
      mql = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`)
      mql.addEventListener('change', handleMediaChange)
    }

    const updateDprAndRedraw = (overrideScaleFactor?: number) => {
      if (disposed) {
        return
      }
      syncExcelDpr(overrideScaleFactor)
      attach()
    }

    const unsubscribeScale = subscribeWindowScaleFactor((scaleFactor) => {
      updateDprAndRedraw(scaleFactor)
    })

    attach()
    return () => {
      disposed = true
      unsubscribeScale()
      if (mql) {
        mql.removeEventListener('change', handleMediaChange)
      }
    }
  }, [syncExcelDpr])

  // 启动 DPR 监听（组件卸载时清理）；必须放在所�?early return 之前
  useEffect(() => {
    const stop = startDprWatcher()
    return () => stop?.()
  }, [startDprWatcher])

  useLayoutEffect(() => {
    const shell = shellRef.current
    if (!shell || !sheets) return
    return () => {
      releaseExcelCanvases(shell)
    }
  }, [filePath, reloadToken, workbookLanguage, sheets])

  useEffect(() => {
    const shell = shellRef.current
    if (!shell || !sheets || !fontLibraryReady) {
      return
    }
    const controller = createExcelHiddenEvictionController({
      onClearTextCaches: () => {
        clearExcelPickerWidthCache()
        clearMeasureTextCache()
      },
      isSaving: () => activeSaveCountRef.current > 0,
      isWindowHidden: isWindowEffectivelyHidden,
      releaseCanvases: () => releaseExcelCanvases(shellRef.current),
      onRestoreViewport: () => {
        setDevicePixelRatio(getCappedExcelDevicePixelRatio())
        const api = workbookRef.current
        if (!api) {
          return
        }
        try {
          if (api.syncViewportSize) {
            api.syncViewportSize(true)
          } else if (typeof window !== 'undefined') {
            window.dispatchEvent(new Event('resize'))
          }
        } catch (error) {
          console.error('[ExcelEditor] Failed to restore worksheet canvas after visibility change:', error)
        }
      },
    })

    const unregisterCache = registerCacheEvictionParticipant({
      id: `excelEditorCanvas:${filePath}`,
      evictIdle: () => controller.evictIdle(),
      clear: () => controller.clear(),
    })

    const handleVisibility = () => {
      controller.handleVisibilityChange()
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', handleVisibility)
    }
    const unsubscribeOccluded = subscribeWindowOccluded(() => {
      controller.handleVisibilityChange()
    })

    return () => {
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', handleVisibility)
      }
      unsubscribeOccluded()
      unregisterCache()
      controller.dispose()
    }
  }, [filePath, sheets, fontLibraryReady])

  useEffect(() => {
    let pendingScrollFrame: number | null = null

    const cancelPendingScroll = () => {
      if (pendingScrollFrame === null) return
      window.cancelAnimationFrame(pendingScrollFrame)
      pendingScrollFrame = null
    }

    const unsubscribe = documentBridge.subscribeDocumentEvents((event: DocumentEvent) => {
      const nextGuard = readGuardState()
      if (recordExcelAgentMutationDuringSettle(nextGuard, event)) {
        applyGuardState(nextGuard)
        armPendingAgentEcho()
      }
      if (event.engine !== 'excel' || (event.type !== 'operation-applied' && event.type !== 'cursor-moved')) return
      const workbook = workbookRef.current
      if (!workbook) return
      if (isExcelWorkbookEditingCell(workbook)) {
        cancelPendingScroll()
        return
      }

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
                const liveWorkbook = workbookRef.current
                if (!liveWorkbook || isExcelWorkbookEditingCell(liveWorkbook)) return
                try {
                  liveWorkbook.scroll?.(scrollOptions)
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
  }, [applyGuardState, armPendingAgentEcho, readGuardState])

  // Preserve live unsaved edits across a workbookLanguage remount: Fortune's
  // initSheetData populates `data` from `celldata`, so live sheets must be
  // projected back to `celldata` with `data: undefined` before remounting.
  // Identity guard blocks cross-document mounting before load useEffect runs.
  const workbookData = useMemo(() => resolveExcelWorkbookData({
    loadedWorkbook,
    filePath,
    reloadToken,
    ready: readyRef.current,
    liveSheets: workbookRef.current?.getAllSheets?.() ?? sheetsRef.current,
  // Only re-snapshot when loadedWorkbook, target identity, or workbookLanguage trigger a mount.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [loadedWorkbook, filePath, reloadToken, workbookLanguage])

  if (loadError) {
    const loadErrorMessage = loadError.code === 'dependency-missing'
      ? t('excelEditor.converterMissing')
      : loadError.code === 'timeout'
        ? t('excelEditor.conversionTimeout')
        : loadError.code === 'file-too-large'
          ? t('excelEditor.fileTooLarge')
          : loadError.code === 'conversion-failed'
            ? t('excelEditor.conversionFailed')
            : t('excelEditor.cannotLoadGeneric')
    return (
      <LiveFeedback
        variant="error"
        className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-sm"
        data-testid="excel-load-error"
        data-error-code={loadError.code}
      >
        <p className="max-w-md text-destructive">
          {loadErrorMessage}
        </p>
        <button
          type="button"
          className="inline-flex items-center justify-center rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground shadow-sm transition-colors hover:bg-accent hover:text-accent-foreground"
          data-testid="excel-load-retry"
          onClick={() => {
            void (async () => {
              setLoadError(null)
              try {
                await desktopApi.process.probeDependencies()
              } catch (probeError) {
                console.warn('[ExcelEditor] Failed to refresh converter dependencies:', probeError)
              }
              setReloadToken((value) => value + 1)
            })()
          }}
        >
          {t('excelEditor.retry')}
        </button>
      </LiveFeedback>
    )
  }

  if (!workbookData) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
        <WaitingText text={t('excelEditor.loading')} />
      </div>
    )
  }

  const unmodeledBannerPartsText = unmodeledParts
    ? formatUnmodeledPartsSummary(unmodeledParts.counts)
    : ''
  let unmodeledBannerMessage = t('excelEditor.unsupportedChartsBanner')
  if (unmodeledBannerPartsText) {
    if (unmodeledPartsAtRisk) {
      unmodeledBannerMessage = t('excelEditor.unmodeledPartsAtRiskBanner', {
        parts: unmodeledBannerPartsText,
      })
    } else {
      unmodeledBannerMessage = t('excelEditor.unmodeledPartsPreservedBanner', {
        parts: unmodeledBannerPartsText,
      })
    }
  }

  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      {hasUnmodeledParts && !chartWarningDismissed && (
        <div
          role="alert"
          data-testid="excel-unsupported-charts-banner"
          data-preservation-mode={unmodeledPartsAtRisk ? 'at-risk' : 'preserved'}
          className={
            unmodeledPartsAtRisk
              ? 'flex shrink-0 items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-900 dark:border-amber-400/30 dark:bg-amber-500/15 dark:text-amber-200'
              : 'flex shrink-0 items-center justify-between gap-2 border-b border-sky-500/30 bg-sky-500/10 px-3 py-1.5 text-xs text-sky-900 dark:border-sky-400/30 dark:bg-sky-500/15 dark:text-sky-200'
          }
        >
          <div className="flex min-w-0 items-center gap-2">
            {unmodeledPartsAtRisk ? (
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden="true" />
            ) : (
              <Info className="h-3.5 w-3.5 shrink-0 text-sky-600 dark:text-sky-400" aria-hidden="true" />
            )}
            <span className="leading-snug">{unmodeledBannerMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => setChartWarningDismissed(true)}
            aria-label={t('excelEditor.dismissChartWarning')}
            title={t('excelEditor.dismissChartWarning')}
            data-testid="excel-unsupported-charts-dismiss"
            className={
              unmodeledPartsAtRisk
                ? 'shrink-0 rounded p-0.5 text-amber-800/80 transition-colors hover:bg-amber-500/20 hover:text-amber-950 dark:text-amber-200/80 dark:hover:bg-amber-400/20 dark:hover:text-amber-100'
                : 'shrink-0 rounded p-0.5 text-sky-800/80 transition-colors hover:bg-sky-500/20 hover:text-sky-950 dark:text-sky-200/80 dark:hover:bg-sky-400/20 dark:hover:text-sky-100'
            }
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>
      )}
      <div
        ref={shellRef}
        // No permanent transform/will-change here: a persistently composited
        // layer is exempt from Chromium's device-pixel snapping, and at
        // fractional DPR (Windows 125%/134%/150%) the whole worksheet canvas
        // gets bilinearly resampled into soft, blurry text. Promotion is applied
        // only while panels animate (see fortune-sheet-theme.css).
        className="excel-editor-shell min-h-0 w-full flex-1"
        data-manages-document-zoom
        data-testid="excel-editor-shell"
      >
        <Workbook
          key={workbookKey}
          ref={handleWorkbookRef}
          data={workbookData}
          devicePixelRatio={devicePixelRatio}
          cellContextMenu={EXCEL_CELL_CONTEXT_MENU}
          onChange={handleChange}
          shouldEmitOp={shouldWatchInitialOperations}
          onOp={handleInitialOperations}
          lang={workbookLanguage}
          defaultFontSize={DEFAULT_SPREADSHEET_FONT_SIZE}
        />
      </div>
    </div>
  )
}
