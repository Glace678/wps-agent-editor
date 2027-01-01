import { alertDialog, confirmDialog, desktopApi } from '@/platform'
import type { SelectionRange } from './text-editor/selection-types'
import { useNotepadPreviewProjection, useNotepadPreviewRefs } from './use-notepad-preview-projection'
import { createNotepadPrintController, type NotepadPrintController } from './text-editor/notepad-print-controller'
import { errorMessage } from '@/platform/app-error'
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type ClipboardEvent as ReactClipboardEvent, type CompositionEvent as ReactCompositionEvent, type FocusEvent as ReactFocusEvent, type FormEvent as ReactFormEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react'
import { commitDocumentNavigation, useEditorStore } from '@/stores/editor.store'
import { useTranslation } from '@/lib/i18n/runtime'
import { baseName, isSamePath } from '@/lib/path'
import { isImeComposing } from '@/lib/ime'
import { WaitingText } from '@/components/ui/animated-ellipsis'
import { LiveFeedback } from '@/components/ui/live-feedback'
import { useOfficeShortcuts, type ShortcutHandlerMap } from '@/lib/office-shortcuts'
import { documentBridge } from '../agent/document-bridge'
import { invalidatePreparedFileCache, readFileBuffer } from '../utils/file-io'
import {
  checkSaveConflict,
  isFileConflictError,
  readFileBaselineStat,
  resolveFileConflictChoice,
  toSaveBaseline,
  type FileBaselineStat,
} from '../utils/save-conflict'
import { registerOpenTabsProvider, selectGuardedSaveAsPath } from '../utils/save-as-guard'
import { DocumentTabBar } from '../components/DocumentTabBar'
import { SaveConfirmDialog } from '../components/SaveConfirmDialog'
import { GoToLineDialog } from './text-editor/dialogs/GoToLineDialog'
import { InsertLinkDialog } from './text-editor/dialogs/InsertLinkDialog'
import { PageSetupDialog, type NotepadPageSetup } from './text-editor/dialogs/PageSetupDialog'
import { SaveAsDialog } from './text-editor/dialogs/SaveAsDialog'
import { FindBar } from './text-editor/FindBar'
import { MarkdownViewModeSelect } from './text-editor/MarkdownViewModeSelect'
import { NotepadCommandBar } from './NotepadCommandBar'
import { NotepadSettingsPage } from './NotepadSettingsPage'
import { applyLineEnding, countLines, decodeTextFile, encodingLabel, getCursorPosition, getLineOffset, lineEndingLabel, type LineEnding, type TextEncoding } from './text-editor-utils'
import { findTableRegions, insertHtmlTableAtSelection, replaceMarkdownBodyRegion, replaceTableInSource, serializePlainTextTableDocument, serializeTableElement, stripTableRegions } from './notepad-tables'
import { isSafeNotepadLink } from './text-editor/escape'
import { formatMarkdownLine, formatPreview, stripMarkdownLinePrefix } from './text-editor/preview-format'
import { fontStretchValue } from './text-editor/format'
import { serializeMarkdownBodyRegion } from './text-editor/markdown'
import {
  convertClipboardPayloadToMarkdown,
  escapeMarkdownLiteralText,
  extractPlainTextFromClipboardPayload,
  serializeRangeToClipboardHtml,
  spliceMarkdownPaste,
  writeFormattedClipboardPayload,
} from './text-editor/clipboard-paste'
import { elementForNode, rangeInsideRoot } from './text-editor/preview-dom'
import { NOTEPAD_FONT_POINT_TO_PIXEL } from './text-editor/zoom'
import { useNotepadTableKeyboard } from './use-notepad-table-keyboard'
import { useNotepadPointerSelection } from './use-notepad-pointer-selection'
import { useNotepadZoom } from './use-notepad-zoom'
import { useNotepadSettingsOverlay } from './use-notepad-settings-overlay'
import { useNotepadFind } from './use-notepad-find'
import {
  DEFAULT_TOTAL_NOTEPAD_HISTORY_CHAR_BUDGET,
  enforceAggregateHistoryBudget,
  initialNotepadHistory,
  NotepadHistory,
  type NotepadHistorySnapshot,
} from './text-editor/history'
import { useNotepadFonts } from './use-notepad-fonts'
import { useNotepadPreferences } from './use-notepad-preferences'
import { useNotepadRecent } from './use-notepad-recent'
import { resolveNotepadFormattedRange, resolveNotepadTableCaret } from './text-editor/table-caret'

interface TextEditorProps {
  filePath: string
  onReady: () => void

  onDirty: () => void
  onDirtyChange?: (dirty: boolean) => void
  onSaveSuccess: (savedPath?: string) => void
  onRegisterSave: (fn: (() => Promise<void>) | null) => void
  showTabBar?: boolean
  /** When embedded under the shell tab strip, tab shortcuts operate on outer document tabs. */
  onShellNextTab?: () => void
  onShellPreviousTab?: () => void
  /** Ctrl+W closes the outer shell tab (not only the inner notepad tab model). */
  onShellCloseTab?: () => void
}

export type { SelectionRange, TableDragCandidate } from './text-editor/selection-types'

interface TextTab {
  id: string
  path: string | null
  name: string
  text: string
  savedText: string
  encoding: TextEncoding
  lineEnding: LineEnding
  selection: SelectionRange
  history: NotepadHistorySnapshot
  dirty: boolean
  baselineStat: FileBaselineStat | null
}

type PendingSavePrompt =
  | { action: 'close'; tab: TextTab }
  | { action: 'new-draft'; tab: TextTab; kind: 'plain' | 'markdown' }

// 「搜索选中内容」与「帮助」外链：抽为顶部具名常量，避免散落在组件体内。
const BING_SEARCH_URL = 'https://www.bing.com/search?q='

const OFFICE_HELP_URL = 'https://support.microsoft.com/office'

function createTabId(): string {
  return `notepad-tab-${crypto.randomUUID()}`
}

export function resolveTextEditorBridgePath(path: string | null, name: string): string {
  return path || name || 'Untitled.txt'
}

export function TextEditor({
  filePath,
  onReady,
  onDirty,
  onDirtyChange,
  onSaveSuccess,
  onRegisterSave,
  showTabBar = true,
  onShellNextTab,
  onShellPreviousTab,
  onShellCloseTab,
}: TextEditorProps) {
  const { language, t } = useTranslation()
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const previewState = useNotepadPreviewRefs()
  const { previewRef, lastPreviewShellRef, livePreviewSourceRef, pendingPlainFormatRef, keepPlainFormattedRef,
    tableDragCandidateRef, selectedTableRef, previewSelectionRef, pendingTableInsertionRef } = previewState
  const editorViewportRef = useRef<HTMLDivElement>(null)
  const tableHistoryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const rowInsertTargetRef = useRef<HTMLTableRowElement | null>(null)
  const textRef = useRef('')
  const savedTextRef = useRef('')
  const composingRef = useRef(false)
  const compositionBaselineRef = useRef<string | null>(null)
  const currentPathRef = useRef<string | null>(filePath)
  const encodingRef = useRef<TextEncoding>('utf-8')
  const lineEndingRef = useRef<LineEnding>('crlf')
  const selectionRef = useRef<SelectionRange>({ start: 0, end: 0 })
  const [history] = useState(() => new NotepadHistory())
  const readyOnceRef = useRef(false)
  const editorRootRef = useRef<HTMLDivElement>(null)
  const zoomStatusRef = useRef<HTMLSpanElement>(null)
  const displayNameRef = useRef(baseName(filePath))
  const dirtyRef = useRef(false)
  const pendingDirtyPathRef = useRef<string | null>(null)
  // Serializes overlapping saves so a second save always waits for the first
  // disk write to settle before snapshotting and writing again.
  const saveChainRef = useRef<Promise<unknown>>(Promise.resolve())
  const tabsRef = useRef<TextTab[]>([])
  useEffect(() => registerOpenTabsProvider(() => tabsRef.current.map((tab) => ({
    id: tab.id,
    path: tab.path ?? '',
    dirty: tab.dirty,
  })).filter((tab) => tab.path.length > 0)), [])
  const [activeTabId, setActiveTabId] = useState(createTabId)
  const activeTabIdRef = useRef(activeTabId)
  const documentSessionTokenRef = useRef(0)

  const setCurrentFile = useEditorStore((state) => state.setCurrentFile)
  const setIsDirty = useEditorStore((state) => state.setIsDirty)

  const [text, setText] = useState('')
  const [displayName, setDisplayName] = useState(() => baseName(filePath))
  const [encoding, setEncoding] = useState<TextEncoding>('utf-8')
  const [lineEnding, setLineEnding] = useState<LineEnding>('crlf')
  const [documentType, setDocumentType] = useState<'plain' | 'markdown'>(() =>
    filePath.toLowerCase().match(/\.(?:md|markdown)$/) ? 'markdown' : 'plain',
  )
  const [markdownView, setMarkdownView] = useState<'formatted' | 'syntax'>(() =>
    'syntax',
  )
  const markdownViewRef = useRef(markdownView)
  markdownViewRef.current = markdownView
  const [settingsInitialSection, setSettingsInitialSection] = useState<
    'theme' | 'font' | 'startup' | 'spelling' | undefined
  >(undefined)
  const [selection, setSelection] = useState<SelectionRange>({ start: 0, end: 0 })
  const [hasPreviewSelection, setHasPreviewSelection] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [saveIssue, setSaveIssue] = useState<{ document: string; message: string } | null>(null)
  const [clipboardIssue, setClipboardIssue] = useState<string | null>(null)
  const [tabs, setTabs] = useState<TextTab[]>([])

  const [canUndo, setCanUndo] = useState(false)
  const [canRedo, setCanRedo] = useState(false)
  const [savePrompt, setSavePrompt] = useState<PendingSavePrompt | null>(null)

  const { statusBar, toggleStatusBar, allowsSpellCheck, settings: preferences } = useNotepadPreferences()
  const { formattingEnabled, recentFilesEnabled, openFileBehavior, wordWrap, autoCorrect } = preferences
  const { recentFiles, rememberSavedFile } = useNotepadRecent(filePath, recentFilesEnabled)
  const font = useNotepadFonts(language)
  const { fontFamily, fontSize, notepadFontSizeRef, fontStyle, fontWeight, fontStretch } = font
  const wordWrapRef = useRef(wordWrap)
  wordWrapRef.current = wordWrap

  const [goToOpen, setGoToOpen] = useState(false)
  const [goToLine, setGoToLine] = useState('1')
  const [linkDialogOpen, setLinkDialogOpen] = useState(false)
  const [linkText, setLinkText] = useState('')
  const [linkUrl, setLinkUrl] = useState('')
  const [pageSetupOpen, setPageSetupOpen] = useState(false)
  const { settingsOpen, setSettingsOpen, settingsOpenRef, settingsPageRef, closeSettings } = useNotepadSettingsOverlay()
  const { zoom, zoomPercent, zoomIn, zoomOut, zoomReset } = useNotepadZoom({
    textareaRef, previewRef, editorRootRef, editorViewportRef, zoomStatusRef, notepadFontSizeRef, wordWrapRef,
    activeTabId, loading, markdownView, settingsOpen, settingsOpenRef, wordWrap, fontSize,
  })
  const [saveAsOpen, setSaveAsOpen] = useState(false)
  const [saveAsEncoding, setSaveAsEncoding] = useState<TextEncoding>('utf-8')
  const [saveAsLineEnding, setSaveAsLineEnding] = useState<LineEnding>('crlf')
  const [pageSetup, setPageSetup] = useState<NotepadPageSetup>({
    size: 'A4',
    orientation: 'portrait',
    margins: { top: 20, right: 20, bottom: 20, left: 20 },
    header: '&f',
    footer: t('notepad.defaultFooter'),
  })
  const pageSetupRef = useRef(pageSetup)
  pageSetupRef.current = pageSetup
  const printControllerRef = useRef<NotepadPrintController | null>(null)

  useEffect(() => {
    const controller = createNotepadPrintController({
      getSnapshot: () => ({
        text: textRef.current,
        lineEnding: lineEndingRef.current,
        pageSetup: pageSetupRef.current,
        displayName: displayNameRef.current,
      }),
    })
    printControllerRef.current = controller
    return () => {
      controller.dispose()
      if (printControllerRef.current === controller) {
        printControllerRef.current = null
      }
    }
  }, [])
  const localizedDefaultsRef = useRef({
    language,
    untitled: t('notepad.untitled'),
    untitledMarkdown: t('notepad.untitledMarkdown'),
    footer: t('notepad.defaultFooter'),
  })

  useEffect(() => {
    const previous = localizedDefaultsRef.current
    if (previous.language === language) return

    const next = {
      language,
      untitled: t('notepad.untitled'),
      untitledMarkdown: t('notepad.untitledMarkdown'),
      footer: t('notepad.defaultFooter'),
    }
    const renameDefault = (name: string) => {
      if (name === previous.untitled) return next.untitled
      if (name === previous.untitledMarkdown) return next.untitledMarkdown
      return name
    }

    const nextTabs = tabsRef.current.map((tab) => tab.path
      ? tab
      : { ...tab, name: renameDefault(tab.name) })
    tabsRef.current = nextTabs
    setTabs(nextTabs)

    if (!currentPathRef.current) {
      const nextName = renameDefault(displayNameRef.current)
      displayNameRef.current = nextName
      setDisplayName(nextName)
    }

    setPageSetup((value) => value.footer === previous.footer
      ? { ...value, footer: next.footer }
      : value)
    localizedDefaultsRef.current = next
  }, [language, t])

  const activeSpellCheck = allowsSpellCheck(displayName)

  const syncHistoryState = useCallback(() => {
    setCanUndo(history.canUndo)
    setCanRedo(history.canRedo)
  }, [history])

  const replaceTabs = useCallback((next: TextTab[]) => {
    const bounded = enforceAggregateHistoryBudget(
      next,
      activeTabIdRef.current,
      DEFAULT_TOTAL_NOTEPAD_HISTORY_CHAR_BUDGET,
      history.snapshot.characters,
    )
    tabsRef.current = bounded
    setTabs(bounded)
  }, [history])

  const captureCurrentTab = useCallback((): TextTab | null => {
    const existing = tabsRef.current.find((tab) => tab.id === activeTabIdRef.current)
    if (!existing) return null
    return {
      ...existing,
      path: currentPathRef.current,
      name: displayNameRef.current,
      text: textRef.current,
      savedText: savedTextRef.current,
      encoding: encodingRef.current,
      lineEnding: lineEndingRef.current,
      selection: { ...selectionRef.current },
      history: history.snapshot,
      dirty: dirtyRef.current,
    }
  }, [])

  const commitCurrentTab = useCallback(() => {
    const snapshot = captureCurrentTab()
    if (!snapshot) return
    replaceTabs(tabsRef.current.map((tab) => tab.id === snapshot.id ? snapshot : tab))
  }, [captureCurrentTab, replaceTabs])

  const registerLoadedTab = useCallback((
    value: string,
    path: string | null,
    name: string,
    nextEncoding: TextEncoding,
    nextEnding: LineEnding,
    baselineStat: FileBaselineStat | null = null,
  ) => {
    const tab: TextTab = {
      id: activeTabIdRef.current,
      path,
      name,
      text: value,
      savedText: value,
      encoding: nextEncoding,
      lineEnding: nextEnding,
      selection: { start: 0, end: 0 },
      history: initialNotepadHistory(value),
      dirty: false,
      baselineStat,
    }
    const exists = tabsRef.current.some((candidate) => candidate.id === tab.id)
    replaceTabs(exists
      ? tabsRef.current.map((candidate) => candidate.id === tab.id ? tab : candidate)
      : [...tabsRef.current, tab])
  }, [replaceTabs])

  const updateDirtyState = useCallback(
    (value: string) => {
      const nextDirty =
        value !== savedTextRef.current || (!currentPathRef.current && value.length > 0)
      dirtyRef.current = nextDirty
      setIsDirty(nextDirty)
      const nextTabs = tabsRef.current.map((tab) => tab.id === activeTabIdRef.current
        ? { ...tab, dirty: nextDirty, text: value }
        : tab)
      tabsRef.current = nextTabs
      setTabs(nextTabs)
      if (onDirtyChange) onDirtyChange(nextDirty)
      else if (nextDirty) onDirty()
    },
    [onDirty, onDirtyChange, setIsDirty],
  )

  const focusSelection = useCallback((start: number, end = start) => {
    selectionRef.current = { start, end }
    setSelection({ start, end })
    requestAnimationFrame(() => {
      const editor = textareaRef.current
      if (!editor) return
      editor.focus()
      editor.setSelectionRange(start, end)
    })
  }, [])

  const restoreTab = useCallback((tab: TextTab) => {
    documentSessionTokenRef.current += 1
    textRef.current = tab.text
    savedTextRef.current = tab.savedText
    composingRef.current = false
    compositionBaselineRef.current = null
    currentPathRef.current = tab.path
    displayNameRef.current = tab.name
    dirtyRef.current = tab.dirty
    encodingRef.current = tab.encoding
    lineEndingRef.current = tab.lineEnding
    selectionRef.current = { ...tab.selection }
    history.restore(tab.history)
    previewSelectionRef.current = null
    setHasPreviewSelection(false)
    setClipboardIssue(null)
    pendingTableInsertionRef.current = null
    pendingPlainFormatRef.current = null
    keepPlainFormattedRef.current = false
    setText(tab.text)
    setDisplayName(tab.name)
    setIsDirty(tab.dirty)
    setEncoding(tab.encoding)
    setLineEnding(tab.lineEnding)
    setDocumentType(tab.name.toLowerCase().match(/\.(?:md|markdown)$/) ? 'markdown' : 'plain')
    setSelection({ ...tab.selection })
    syncHistoryState()
    documentBridge.setPlainText(tab.text, resolveTextEditorBridgePath(tab.path, tab.name), 'system')
    requestAnimationFrame(() => focusSelection(tab.selection.start, tab.selection.end))
  }, [focusSelection, setIsDirty, syncHistoryState])

  const syncBridge = useCallback((value: string) => {
    const bridgePath = resolveTextEditorBridgePath(currentPathRef.current, displayNameRef.current)
    const current = documentBridge.getState()
    if (
      current.kind === 'text'
      && current.filePath !== null
      && isSamePath(current.filePath, bridgePath)
      && current.plainText === value
    ) {
      return
    }
    documentBridge.setPlainText(value, bridgePath, 'user')
  }, [])

  const applyText = useCallback(
    (
      value: string,
      start: number,
      end: number,
      recordHistory: boolean,
      syncToBridge = true,
      updateDirty = true,
    ) => {
      textRef.current = value
      setText(value)
      selectionRef.current = { start, end }
      setSelection({ start, end })

      if (recordHistory) {
        history.record(value, start, end)
        syncHistoryState()
        if (tabsRef.current.length > 1) {
          const bounded = enforceAggregateHistoryBudget(
            tabsRef.current,
            activeTabIdRef.current,
            DEFAULT_TOTAL_NOTEPAD_HISTORY_CHAR_BUDGET,
            history.snapshot.characters,
          )
          if (bounded !== tabsRef.current) {
            tabsRef.current = bounded
            setTabs(bounded)
          }
        }
      }

      if (syncToBridge) syncBridge(value)
      if (updateDirty) updateDirtyState(value)
    },
    [history, syncBridge, syncHistoryState, updateDirtyState],
  )

  useEffect(() => documentBridge.subscribePlainText((value) => {
    if (value === textRef.current) return
    const cursor = Math.min(selectionRef.current.start, value.length)
    applyText(value, cursor, cursor, true, false)
  }), [applyText])

  useEffect(() => {
    documentBridge.setPlainTextLocateHandler(({ line, column, offset, searchText }) => {
      const content = textRef.current
      let start = 0
      let end = 0

      if (typeof line === 'number' && Number.isFinite(line) && line >= 1) {
        const lines = content.split('\n')
        const targetLineIdx = Math.min(Math.max(0, Math.floor(line) - 1), Math.max(0, lines.length - 1))
        let pos = 0
        for (let i = 0; i < targetLineIdx; i += 1) {
          pos += (lines[i]?.length ?? 0) + 1
        }
        const colOffset = typeof column === 'number' && Number.isFinite(column) && column >= 1
          ? Math.min(Math.floor(column) - 1, lines[targetLineIdx]?.length ?? 0)
          : 0
        start = Math.min(content.length, pos + colOffset)
        end = Math.min(content.length, pos + (lines[targetLineIdx]?.length ?? 0))
      } else if (typeof offset === 'number' && Number.isFinite(offset)) {
        start = Math.max(0, Math.min(Math.floor(offset), content.length))
        end = searchText
          ? Math.min(content.length, start + searchText.length)
          : start
      } else if (searchText) {
        const idx = content.indexOf(searchText)
        if (idx < 0) return false
        start = idx
        end = idx + searchText.length
      } else {
        return false
      }

      focusSelection(start, end)
      requestAnimationFrame(() => {
        const editor = textareaRef.current
        if (!editor) return
        const totalLines = Math.max(1, content.split('\n').length)
        const linesBefore = content.slice(0, start).split('\n').length - 1
        const ratio = linesBefore / totalLines
        editor.scrollTop = Math.max(0, Math.floor(editor.scrollHeight * ratio - editor.clientHeight / 3))
      })
      return true
    })
    return () => documentBridge.setPlainTextLocateHandler(null)
  }, [focusSelection])

  const resetDocument = useCallback(
    (
      value: string,
      path: string | null,
      name: string,
      nextEncoding: TextEncoding,
      nextEnding: LineEnding,
      baselineStat: FileBaselineStat | null = null,
      bridgeSource: 'system' | 'user' = 'system',
    ) => {
      documentSessionTokenRef.current += 1
      textRef.current = value
      savedTextRef.current = value
      composingRef.current = false
      compositionBaselineRef.current = null
      currentPathRef.current = path
      displayNameRef.current = name
      dirtyRef.current = false
      encodingRef.current = nextEncoding
      lineEndingRef.current = nextEnding
      selectionRef.current = { start: 0, end: 0 }
      history.reset(value)
      previewSelectionRef.current = null
      setHasPreviewSelection(false)
      setClipboardIssue(null)
      pendingTableInsertionRef.current = null
      pendingPlainFormatRef.current = null
      keepPlainFormattedRef.current = false
      setText(value)
      setDisplayName(name)
      setEncoding(nextEncoding)
      setLineEnding(nextEnding)
      const isMd = Boolean(name.toLowerCase().match(/\.(?:md|markdown)$/))
      setDocumentType(isMd ? 'markdown' : 'plain')
      if (isMd) setMarkdownView('syntax')
      setSelection({ start: 0, end: 0 })
      setIsDirty(false)
      syncHistoryState()
      documentBridge.setPlainText(value, resolveTextEditorBridgePath(path, name), bridgeSource)
      registerLoadedTab(value, path, name, nextEncoding, nextEnding, baselineStat)
    },
    [registerLoadedTab, setIsDirty, syncHistoryState],
  )

  // Menu and keyboard handlers have no awaiting caller. Keep the draft intact
  // and show the actual localized disk error there; modal saves still reject to
  // their close guard so a failed write can never dismiss a dirty tab.
  const userSave = useCallback(async (operation: () => Promise<unknown>) => {
    const document = displayName
    setSaveIssue(null)
    try {
      await operation()
    } catch (error) {
      setSaveIssue({ document, message: errorMessage(error) })
    }
  }, [displayName])

  const saveDocument = useCallback(
    (
      saveAs: boolean,
      options?: { encoding: TextEncoding; lineEnding: LineEnding },
      tabId = activeTabIdRef.current,
    ): Promise<boolean> => {
      const runSave = async (): Promise<boolean> => {
        const requested = tabsRef.current.find((tab) => tab.id === tabId)
        if (!requested) return false
        let target = requested.path
        let needsSaveAs = saveAs || !target

        const reloadTabFromDisk = async (reloadPath: string): Promise<boolean> => {
          invalidatePreparedFileCache(reloadPath)
          const [reloadedStat, buffer] = await Promise.all([
            readFileBaselineStat(reloadPath, (path) => desktopApi.files.stat(path)),
            readFileBuffer(reloadPath),
          ])
          const latestAfterReload = tabsRef.current.find((tab) => tab.id === tabId)
          if (!latestAfterReload || latestAfterReload.path !== requested.path) {
            return false
          }
          const decoded = decodeTextFile(buffer)
          const name = baseName(reloadPath)
          if (activeTabIdRef.current === tabId) {
            resetDocument(decoded.text, reloadPath, name, decoded.encoding, decoded.lineEnding, reloadedStat, 'user')
            onSaveSuccess()
          } else {
            replaceTabs(tabsRef.current.map((tab) => tab.id === tabId
              ? {
                  ...tab,
                  path: reloadPath,
                  name,
                  text: decoded.text,
                  savedText: decoded.text,
                  encoding: decoded.encoding,
                  lineEnding: decoded.lineEnding,
                  selection: { start: 0, end: 0 },
                  history: initialNotepadHistory(decoded.text),
                  dirty: false,
                  baselineStat: reloadedStat,
                }
              : tab))
          }
          return true
        }

        if (!needsSaveAs && target) {
          const decision = await checkSaveConflict({
            filePath: target,
            baseline: requested.baselineStat,
            stat: (path) => desktopApi.files.stat(path),
            confirm: (message) => confirmDialog(message),
            conflictMessage: t('appShell.externalSaveConflict'),
          })
          const afterCheck = tabsRef.current.find((tab) => tab.id === tabId)
          if (!afterCheck || afterCheck.path !== requested.path) return false
          if (decision === 'reload') {
            return reloadTabFromDisk(target)
          }
          if (decision === 'save-as') {
            needsSaveAs = true
          }
        }

        if (needsSaveAs) {
          const name = requested.name
          const defaultName = /\.[^./\\]+$/.test(name) ? name : name + '.txt'
          target = await selectGuardedSaveAsPath(defaultName, requested.path ?? filePath)
        }
        const current = tabsRef.current.find((tab) => tab.id === tabId)
        if (!target || !current || current.path !== requested.path) return false

        // The queue serializes disk writes, not typing or tab navigation.
        // Remember only what was actually written, even for background tabs.
        const active = activeTabIdRef.current === tabId
        const value = active ? textRef.current : current.text
        const targetLineEnding = options?.lineEnding ?? (active ? lineEndingRef.current : current.lineEnding)
        const targetEncoding = options?.encoding ?? (active ? encodingRef.current : current.encoding)
        const encodedText = applyLineEnding(value, targetLineEnding)
        const expectedBaseline = !needsSaveAs && requested.path && isSamePath(target, requested.path)
          ? toSaveBaseline(requested.baselineStat)
          : undefined
        try {
          await desktopApi.documents.saveText(
            target,
            encodedText,
            targetEncoding,
            expectedBaseline ? { expectedBaseline } : undefined,
          )
        } catch (error) {
          if (!isFileConflictError(error) || needsSaveAs) {
            throw error
          }
          const choice = await resolveFileConflictChoice({
            fileName: baseName(target),
            filePath: target,
            confirm: (message) => confirmDialog(message),
            conflictMessage: t('appShell.externalSaveConflict'),
          })
          const afterConflict = tabsRef.current.find((tab) => tab.id === tabId)
          if (!afterConflict || afterConflict.path !== requested.path) {
            return false
          }
          if (choice === 'overwrite') {
            await desktopApi.documents.saveText(target, encodedText, targetEncoding, { forceOverwrite: true })
          } else if (choice === 'reload') {
            return reloadTabFromDisk(target)
          } else if (choice === 'save-as') {
            const name = requested.name
            const defaultName = /\.[^./\\]+$/.test(name) ? name : name + '.txt'
            const selected = await selectGuardedSaveAsPath(defaultName, requested.path ?? filePath)
            const latestBeforeSaveAs = tabsRef.current.find((tab) => tab.id === tabId)
            if (!selected || !latestBeforeSaveAs || latestBeforeSaveAs.path !== requested.path) {
              return false
            }
            target = selected
            await desktopApi.documents.saveText(target, encodedText, targetEncoding)
          } else {
            return false
          }
        }
        invalidatePreparedFileCache(target)
        const nextBaseline = await readFileBaselineStat(target, (path) => desktopApi.files.stat(path))

        const latest = tabsRef.current.find((tab) => tab.id === tabId)
        if (!latest || latest.path !== requested.path) return false
        const stillActive = activeTabIdRef.current === tabId
        const dirty = (stillActive ? textRef.current : latest.text) !== value
        const name = baseName(target)
        replaceTabs(tabsRef.current.map((tab) => tab.id === tabId
          ? {
              ...tab,
              path: target,
              name,
              savedText: value,
              encoding: targetEncoding,
              lineEnding: targetLineEnding,
              dirty,
              baselineStat: nextBaseline,
            }
          : tab))
        if (!stillActive) return !dirty

        savedTextRef.current = value
        if (currentPathRef.current !== target) {
          documentSessionTokenRef.current += 1
        }
        currentPathRef.current = target
        displayNameRef.current = name
        dirtyRef.current = dirty
        encodingRef.current = targetEncoding
        lineEndingRef.current = targetLineEnding
        setDisplayName(name)
        setIsDirty(dirty)
        setEncoding(targetEncoding)
        setLineEnding(targetLineEnding)
        setDocumentType(/\.(?:md|markdown)$/i.test(name) ? 'markdown' : 'plain')
        documentBridge.setPlainText(textRef.current, target, 'system')
        if (!isSamePath(target, filePath)) {
          if (dirty) {
            pendingDirtyPathRef.current = target
            commitDocumentNavigation(target, name)
          } else {
            pendingDirtyPathRef.current = null
            onSaveSuccess(target)
            setCurrentFile(target, name)
          }
        } else if (dirty) {
          pendingDirtyPathRef.current = null
          onDirty()
        } else {
          pendingDirtyPathRef.current = null
          onSaveSuccess()
        }
        // Recent-file bookkeeping is independent of the durable write.
        rememberSavedFile(target)
        return !dirty
      }

      const result = saveChainRef.current.then(runSave, runSave)
      saveChainRef.current = result
      return result
    },
    [filePath, onDirty, onSaveSuccess, rememberSavedFile, replaceTabs, resetDocument, setCurrentFile, setIsDirty, t],
  )

  const saveAllDocuments = useCallback(async () => {
    commitCurrentTab()
    // Save by identity without borrowing focus or restoring a stale tab.
    const dirtyTabs = tabsRef.current.filter((tab) => tab.dirty)
    for (const tab of dirtyTabs) {
      const saved = await saveDocument(false, undefined, tab.id)
      if (!saved && !tab.path) break
    }
  }, [commitCurrentTab, saveDocument])

  useEffect(() => {
    if (
      !pendingDirtyPathRef.current
      || !isSamePath(pendingDirtyPathRef.current, filePath)
    ) {
      return
    }
    pendingDirtyPathRef.current = null
    let cancelled = false
    // Defer past the shell's parent tab-creation effect so LightweightDocumentEditor
    // has already added the Save As target tab before marking it dirty.
    queueMicrotask(() => {
      if (!cancelled && dirtyRef.current) onDirty()
    })
    return () => {
      cancelled = true
    }
  }, [filePath, onDirty])

  useEffect(() => {
    setSaveIssue(null)
    setClipboardIssue(null)
    setSavePrompt(null)
    if (tableHistoryTimerRef.current) {
      clearTimeout(tableHistoryTimerRef.current)
      tableHistoryTimerRef.current = null
    }
    const clearTableTimer = () => {
      if (tableHistoryTimerRef.current) {
        clearTimeout(tableHistoryTimerRef.current)
        tableHistoryTimerRef.current = null
      }
    }

    if (
      tabsRef.current.length > 0
      && currentPathRef.current
      && isSamePath(currentPathRef.current, filePath)
    ) {
      documentBridge.setPlainText(textRef.current, filePath, 'system')
      setLoading(false)
      readyOnceRef.current = true
      onReady()
      return () => {
        clearTableTimer()
        documentBridge.clear()
      }
    }

    if (showTabBar) {
      const existingTab = tabsRef.current.find((tab) => tab.path !== null && isSamePath(tab.path, filePath))
      if (existingTab) {
        commitCurrentTab()
        activeTabIdRef.current = existingTab.id
        setActiveTabId(existingTab.id)
        restoreTab(existingTab)
        setLoading(false)
        readyOnceRef.current = true
        onReady()
        return () => {
          clearTableTimer()
          documentBridge.clear()
        }
      }

      if (tabsRef.current.length > 0) {
        commitCurrentTab()
        const nextId = createTabId()
        activeTabIdRef.current = nextId
        setActiveTabId(nextId)
      }
    } else {
      // In shell-managed tab mode, closed tabs live outside TextEditor; always
      // read from disk so reopened files never serve stale in-memory state.
      tabsRef.current = []
      const nextId = createTabId()
      activeTabIdRef.current = nextId
      setActiveTabId(nextId)
    }

    let cancelled = false
    documentSessionTokenRef.current += 1
    setLoading(true)
    setError(false)
    readyOnceRef.current = false
    documentBridge.clear()
    onRegisterSave(null)

    async function load() {
      try {
        const [openStat, buffer] = await Promise.all([
          readFileBaselineStat(filePath, (path) => desktopApi.files.stat(path)),
          readFileBuffer(filePath),
        ])
        if (cancelled) return
        const decoded = decodeTextFile(buffer)
        const name = baseName(filePath)
        resetDocument(decoded.text, filePath, name, decoded.encoding, decoded.lineEnding, openStat)
        setLoading(false)
        if (!readyOnceRef.current) {
          readyOnceRef.current = true
          onReady()
        }
      } catch (loadError) {
        if (cancelled) return
        console.error('[TextEditor] text file load failed:', loadError)
        setError(true)
        setLoading(false)
      }
    }

    void load()
    return () => {
      cancelled = true
      clearTableTimer()
      documentBridge.clear()
      onRegisterSave(null)
    }
  }, [commitCurrentTab, filePath, onReady, onRegisterSave, resetDocument, restoreTab, showTabBar])

  useEffect(() => {
    onRegisterSave(async () => {
      if (!await saveDocument(false)) {
        throw new Error(t('errors.cancelled'))
      }
    })
  }, [onRegisterSave, saveDocument, t])

  const currentSelection = useCallback((): SelectionRange => {
    const editor = textareaRef.current
    if (!editor) return selectionRef.current
    return { start: editor.selectionStart, end: editor.selectionEnd }
  }, [])

  const syncSelection = useCallback(() => {
    const next = currentSelection()
    selectionRef.current = next
    setSelection(next)
  }, [currentSelection])

  const capturePreviewSelection = useCallback(() => {
    const root = previewRef.current
    const domSelection = window.getSelection()
    if (!root || !domSelection || domSelection.rangeCount === 0) return
    const range = domSelection.getRangeAt(0)
    if (!rangeInsideRoot(root, range)) return
    previewSelectionRef.current = range.cloneRange()
    setHasPreviewSelection(!range.collapsed && range.toString().length > 0)
  }, [previewRef, previewSelectionRef])

  useEffect(() => {
    if (markdownView !== 'formatted') {
      previewSelectionRef.current = null
      setHasPreviewSelection(false)
      return
    }
    document.addEventListener('selectionchange', capturePreviewSelection)
    return () => document.removeEventListener('selectionchange', capturePreviewSelection)
  }, [capturePreviewSelection, markdownView, previewSelectionRef])

  const replaceSelection = useCallback(
    (replacement: string, selectReplacement = false) => {
      const range = currentSelection()
      const next =
        textRef.current.slice(0, range.start) + replacement + textRef.current.slice(range.end)
      const start = range.start
      const end = start + replacement.length
      applyText(next, selectReplacement ? start : end, end, true)
      focusSelection(selectReplacement ? start : end, end)
    },
    [applyText, currentSelection, focusSelection],
  )

  const { findOpen, openFind, closeFind, navigateFind, setFindOpen, findBarProps } = useNotepadFind({
    text, selection, textRef, textareaRef, previewRef, currentSelection, focusSelection, replaceSelection, applyText,
  })

  const handleTextareaCompositionStart = useCallback(() => {
    composingRef.current = true
    compositionBaselineRef.current = textRef.current
  }, [])

  const finishTextareaComposition = useCallback((target: HTMLTextAreaElement) => {
    composingRef.current = false
    const baseline = compositionBaselineRef.current ?? history.current?.text ?? textRef.current
    compositionBaselineRef.current = null
    const finalValue = target.value
    const start = target.selectionStart
    const end = target.selectionEnd
    if (finalValue !== baseline) {
      applyText(finalValue, start, end, true, true, true)
    } else if (finalValue !== textRef.current) {
      applyText(finalValue, start, end, false, false, false)
    } else {
      selectionRef.current = { start, end }
      setSelection({ start, end })
    }
  }, [applyText, history])

  const handleTextareaCompositionEnd = useCallback(
    (event: ReactCompositionEvent<HTMLTextAreaElement>) => {
      finishTextareaComposition(event.currentTarget)
    },
    [finishTextareaComposition],
  )

  const handleTextareaBlur = useCallback(
    (event: ReactFocusEvent<HTMLTextAreaElement>) => {
      if (composingRef.current) {
        finishTextareaComposition(event.currentTarget)
      }
      syncSelection()
    },
    [finishTextareaComposition, syncSelection],
  )

  const handleChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    const value = event.currentTarget.value
    const start = event.currentTarget.selectionStart
    const end = event.currentTarget.selectionEnd
    const nativeComposing = Boolean((event.nativeEvent as InputEvent | undefined)?.isComposing)
    if (composingRef.current || nativeComposing) {
      if (!composingRef.current) {
        composingRef.current = true
        compositionBaselineRef.current = textRef.current
      }
      applyText(value, start, end, false, false, false)
      return
    }
    if (value === textRef.current && history.current?.text === value) {
      selectionRef.current = { start, end }
      setSelection({ start, end })
      return
    }
    applyText(value, start, end, true)
  }

  const visitHistory = useCallback((direction: -1 | 1) => {
    const entry = history.move(direction)
    if (!entry) return
    // Repaint a formatted table from restored source rather than its previously live DOM.
    lastPreviewShellRef.current = null
    applyText(entry.text, entry.start, entry.end, false)
    syncHistoryState()
    focusSelection(entry.start, entry.end)
  }, [applyText, focusSelection, history, syncHistoryState])
  const undo = useCallback(() => visitHistory(-1), [visitHistory])
  const redo = useCallback(() => visitHistory(1), [visitHistory])

  const resetToFreshDraft = useCallback((kind: 'plain' | 'markdown') => {
    if (!showTabBar) {
      tabsRef.current = []
    } else {
      commitCurrentTab()
    }
    const nextId = createTabId()
    activeTabIdRef.current = nextId
    setActiveTabId(nextId)
    const name = kind === 'markdown' ? t('notepad.untitledMarkdown') : t('notepad.untitled')
    resetDocument('', null, name, 'utf-8', 'crlf')
    if (kind === 'markdown') {
      setMarkdownView('syntax')
    }
    setFindOpen(false)
    requestAnimationFrame(() => textareaRef.current?.focus())
  }, [commitCurrentTab, resetDocument, setFindOpen, showTabBar, t])

  const startNewDocument = useCallback((kind: 'plain' | 'markdown') => {
    if (!showTabBar) {
      commitCurrentTab()
      const activeTab = tabsRef.current.find((tab) => tab.id === activeTabIdRef.current)
      if (activeTab?.dirty || dirtyRef.current) {
        const promptTab: TextTab = activeTab ?? {
          id: activeTabIdRef.current,
          path: currentPathRef.current,
          name: displayNameRef.current,
          text: textRef.current,
          savedText: savedTextRef.current,
          encoding: encodingRef.current,
          lineEnding: lineEndingRef.current,
          selection: { ...selectionRef.current },
          history: history.snapshot,
          dirty: true,
          baselineStat: null,
        }
        setSavePrompt({ action: 'new-draft', tab: promptTab, kind })
        return
      }
    }
    resetToFreshDraft(kind)
  }, [commitCurrentTab, history, resetToFreshDraft, showTabBar])

  const newDocument = useCallback(() => {
    startNewDocument('plain')
  }, [startNewDocument])

  const newMarkdownDocument = useCallback(() => {
    startNewDocument('markdown')
  }, [startNewDocument])

  const openDocument = useCallback(async () => {
    const selected = await desktopApi.files.selectFile('text')
    if (!selected) return
    const target = selected.path
    if (openFileBehavior === 'window') {
      await desktopApi.app.newWindow(target)
      return
    }
    await desktopApi.files.open(target)
    setCurrentFile(target)
  }, [openFileBehavior, setCurrentFile])

  const openRecentDocument = useCallback(async (target: string) => {
    if (openFileBehavior === 'window') {
      await desktopApi.app.newWindow(target)
      return
    }
    await desktopApi.files.open(target)
    setCurrentFile(target)
  }, [openFileBehavior, setCurrentFile])

  const switchTab = useCallback((tabId: string) => {
    if (tabId === activeTabIdRef.current) return
    commitCurrentTab()
    const target = tabsRef.current.find((tab) => tab.id === tabId)
    if (!target) return
    activeTabIdRef.current = tabId
    setActiveTabId(tabId)
    restoreTab(target)
    setFindOpen(false)
  }, [commitCurrentTab, restoreTab])

  const performCloseTab = useCallback((tabId: string) => {
    if (tabId === activeTabIdRef.current) commitCurrentTab()
    const currentTabs = tabsRef.current
    const index = currentTabs.findIndex((tab) => tab.id === tabId)
    if (index < 0) return
    if (currentTabs.length === 1) {
      setCurrentFile(null)
      return
    }
    const remaining = currentTabs.filter((candidate) => candidate.id !== tabId)
    replaceTabs(remaining)
    if (tabId !== activeTabIdRef.current) return
    const next = remaining[Math.min(index, remaining.length - 1)]
    activeTabIdRef.current = next.id
    setActiveTabId(next.id)
    restoreTab(next)
  }, [commitCurrentTab, replaceTabs, restoreTab, setCurrentFile])

  const closeTab = useCallback((tabId: string, force = false) => {
    if (tabId === activeTabIdRef.current) commitCurrentTab()
    const currentTabs = tabsRef.current
    const index = currentTabs.findIndex((tab) => tab.id === tabId)
    if (index < 0) return
    const tab = currentTabs[index]
    if (tab.dirty && !force) {
      setSavePrompt({ action: 'close', tab })
      return
    }
    performCloseTab(tabId)
  }, [commitCurrentTab, performCloseTab])

  const closeDocument = useCallback(() => {
    if (!showTabBar && onShellCloseTab) {
      onShellCloseTab()
      return
    }
    closeTab(activeTabIdRef.current)
  }, [closeTab, onShellCloseTab, showTabBar])

  const handleDialogSave = useCallback(async () => {
    if (!savePrompt) return
    const saved = await saveDocument(false, undefined, savePrompt.tab.id)
    if (!saved) return
    if (savePrompt.action === 'new-draft') {
      resetToFreshDraft(savePrompt.kind)
    } else {
      performCloseTab(savePrompt.tab.id)
    }
    setSavePrompt(null)
  }, [performCloseTab, resetToFreshDraft, saveDocument, savePrompt])

  const handleDialogDontSave = useCallback(() => {
    if (savePrompt) {
      if (savePrompt.action === 'new-draft') {
        onSaveSuccess()
        resetToFreshDraft(savePrompt.kind)
      } else {
        performCloseTab(savePrompt.tab.id)
      }
    }
    setSavePrompt(null)
  }, [onSaveSuccess, performCloseTab, resetToFreshDraft, savePrompt])

  const handleDialogCancel = useCallback(() => {
    setSavePrompt(null)
  }, [])

  const mountedRef = useRef(true)
  const pendingWindowActionRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      documentSessionTokenRef.current += 1
    }
  }, [])

  const closeWindow = useCallback(() => {
    if (!showTabBar) {
      void desktopApi.app.close()
      return
    }
    if (pendingWindowActionRef.current) return
    pendingWindowActionRef.current = true
    void (async () => {
      try {
        commitCurrentTab()
        const dirtyTabs = tabsRef.current.filter((tab) => tab.dirty)
        if (dirtyTabs.length > 0) {
          const names = new Intl.ListFormat(language, { style: 'long', type: 'conjunction' })
            .format(dirtyTabs.map((tab) => tab.name))
          const confirmed = await confirmDialog(t('notepad.discardChanges', { names }))
          if (!mountedRef.current || !confirmed) return
        }
        void desktopApi.app.close()
      } catch (cause) {
        console.warn('[TextEditor] closeWindow confirmation failed:', cause)
      } finally {
        pendingWindowActionRef.current = false
      }
    })()
  }, [commitCurrentTab, language, showTabBar, t])

  const exitApplication = useCallback(() => {
    if (!showTabBar) {
      void desktopApi.app.quit()
      return
    }
    if (pendingWindowActionRef.current) return
    pendingWindowActionRef.current = true
    void (async () => {
      try {
        commitCurrentTab()
        const dirtyTabs = tabsRef.current.filter((tab) => tab.dirty)
        if (dirtyTabs.length > 0) {
          const names = new Intl.ListFormat(language, { style: 'long', type: 'conjunction' })
            .format(dirtyTabs.map((tab) => tab.name))
          const confirmed = await confirmDialog(t('notepad.discardChanges', { names }))
          if (!mountedRef.current || !confirmed) return
        }
        void desktopApi.app.quit()
      } catch (cause) {
        console.warn('[TextEditor] exitApplication confirmation failed:', cause)
      } finally {
        pendingWindowActionRef.current = false
      }
    })()
  }, [commitCurrentTab, language, showTabBar, t])

  const syncPlainPreviewToSource = useCallback((recordHistory: boolean) => {
    const root = previewRef.current
    if (!root) return

    const next = serializePlainTextTableDocument(root)
    if (next === textRef.current) return

    livePreviewSourceRef.current = next
    lastPreviewShellRef.current = stripTableRegions(next)
    const selection = selectionRef.current
    applyText(next, selection.start, selection.end, recordHistory)
  }, [applyText])

  const syncMarkdownTableToSource = useCallback((table: HTMLTableElement, recordHistory = false) => {
    const root = previewRef.current
    if (!root) return
    const rawIndex = table.getAttribute('data-notepad-table-index')
    const tableIndex = rawIndex !== null
      ? Number.parseInt(rawIndex, 10)
      : Array.from(root.querySelectorAll('table')).indexOf(table)
    if (tableIndex < 0) return

    const next = replaceTableInSource(
      textRef.current,
      tableIndex,
      serializeTableElement(table),
    )
    if (next === textRef.current) return

    // Only the active table is replaced. Pipe tables and richer raw HTML tables
    // elsewhere in the document remain byte-identical.
    livePreviewSourceRef.current = next
    lastPreviewShellRef.current = stripTableRegions(next)
    const caret = selectionRef.current
    applyText(next, caret.start, caret.end, recordHistory)
  }, [applyText])

  const getActivePreviewRange = useCallback((): Range | null => {
    const root = previewRef.current
    if (!root) return null
    const domSelection = window.getSelection()
    const live = domSelection && domSelection.rangeCount > 0 ? domSelection.getRangeAt(0) : null
    if (live && rangeInsideRoot(root, live)) {
      return live.cloneRange()
    }
    const remembered = previewSelectionRef.current
    if (remembered && rangeInsideRoot(root, remembered)) {
      return remembered.cloneRange()
    }
    return null
  }, [previewRef, previewSelectionRef])

  const syncPreviewNodesToSource = useCallback((nodes: Array<Node | null>, recordHistory: boolean) => {
    const root = previewRef.current
    if (!root) return
    if (documentType === 'plain') {
      syncPlainPreviewToSource(recordHistory)
      return
    }

    const tables = new Set<HTMLTableElement>()
    const regions = new Set<HTMLElement>()
    for (const node of nodes) {
      if (!node) continue
      const anchor = elementForNode(node)
      const cell = anchor?.closest?.('th, td') as HTMLTableCellElement | null
      if (cell && root.contains(cell)) {
        const table = cell.closest('table') as HTMLTableElement | null
        if (table && root.contains(table)) tables.add(table)
        continue
      }
      const region = anchor?.closest?.('[data-notepad-markdown-region]') as HTMLElement | null
      if (region && root.contains(region)) regions.add(region)
    }

    for (const table of tables) {
      syncMarkdownTableToSource(table, recordHistory)
    }
    for (const region of regions) {
      const regionIndex = Number.parseInt(
        region.getAttribute('data-notepad-markdown-region') ?? '',
        10,
      )
      if (!Number.isInteger(regionIndex)) continue
      const next = replaceMarkdownBodyRegion(
        textRef.current,
        regionIndex,
        serializeMarkdownBodyRegion(region),
      )
      if (next !== textRef.current) {
        livePreviewSourceRef.current = next
        lastPreviewShellRef.current = stripTableRegions(next)
        applyText(next, selectionRef.current.start, selectionRef.current.end, recordHistory)
      }
    }
  }, [applyText, documentType, previewRef, syncMarkdownTableToSource, syncPlainPreviewToSource])

  const deletePreviewSelection = useCallback((): string | null => {
    const root = previewRef.current
    const range = getActivePreviewRange()
    if (!root || !range || range.collapsed) return null
    const selectedText = range.toString()
    const startContainer = range.startContainer
    const endContainer = range.endContainer

    range.deleteContents()
    range.collapse(true)
    const domSelection = window.getSelection()
    if (domSelection) {
      domSelection.removeAllRanges()
      domSelection.addRange(range)
    }
    previewSelectionRef.current = range.cloneRange()
    setHasPreviewSelection(false)

    syncPreviewNodesToSource([startContainer, endContainer, range.startContainer], true)
    return selectedText
  }, [getActivePreviewRange, previewRef, previewSelectionRef, syncPreviewNodesToSource])

  const captureClipboardSession = useCallback(() => ({
    tabId: activeTabIdRef.current,
    path: currentPathRef.current,
    token: documentSessionTokenRef.current,
    view: markdownViewRef.current,
  }), [])

  const isClipboardSessionCurrent = useCallback((captured: {
    tabId: string
    path: string | null
    token: number
    view: 'formatted' | 'syntax'
  }) => (
    mountedRef.current
    && activeTabIdRef.current === captured.tabId
    && currentPathRef.current === captured.path
    && documentSessionTokenRef.current === captured.token
    && markdownViewRef.current === captured.view
  ), [])

  const pasteIntoFormattedView = useCallback((
    payload: { html?: string; plain?: string },
    explicitRange?: Range | null,
    options?: { plainTextOnly?: boolean },
  ) => {
    const root = previewRef.current
    const range = explicitRange !== undefined ? explicitRange : getActivePreviewRange()
    const plain = (payload.plain ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    const startAnchor = range ? elementForNode(range.startContainer) : null
    const endAnchor = range ? elementForNode(range.endContainer) : null
    const startCell = startAnchor?.closest?.('th, td') as HTMLTableCellElement | null
    const endCell = endAnchor?.closest?.('th, td') as HTMLTableCellElement | null
    const inSingleTableCell = Boolean(
      root
      && startCell
      && endCell
      && startCell === endCell
      && root.contains(startCell),
    )

    if (inSingleTableCell || documentType === 'plain') {
      const textToInsert = extractPlainTextFromClipboardPayload({
        html: payload.html,
        plain,
      })
      if (!textToInsert) return
      if (root && range && rangeInsideRoot(root, range)) {
        const host = startAnchor?.closest?.<HTMLElement>('[contenteditable="true"]')
        host?.focus({ preventScroll: true })
        if (!range.collapsed) range.deleteContents()
        const textNode = document.createTextNode(textToInsert)
        range.insertNode(textNode)
        range.setStartAfter(textNode)
        range.collapse(true)
        const domSelection = window.getSelection()
        if (domSelection) {
          domSelection.removeAllRanges()
          domSelection.addRange(range)
        }
        previewSelectionRef.current = range.cloneRange()
        setHasPreviewSelection(false)
        syncPreviewNodesToSource([range.startContainer, startCell], true)
      } else if (documentType === 'plain') {
        replaceSelection(textToInsert)
      }
      return
    }

    const plainTextOnly = Boolean(options?.plainTextOnly)
    const rawPlain = plainTextOnly
      ? extractPlainTextFromClipboardPayload({ html: payload.html, plain })
      : ''
    const converted = plainTextOnly
      ? (documentType === 'markdown' && markdownViewRef.current === 'formatted'
          ? escapeMarkdownLiteralText(rawPlain)
          : rawPlain)
      : convertClipboardPayloadToMarkdown(payload)
    if (!converted) return

    const resolved = resolveNotepadFormattedRange(
      textRef.current,
      root,
      range,
      documentType,
    ) ?? (
      explicitRange === undefined
      && range === null
      && textRef.current.length === 0
        ? { source: '', range: { start: 0, end: 0 } }
        : null
    )
    if (!resolved) return

    const { source, range: sourceRange } = resolved
    const start = Math.max(0, Math.min(source.length, Math.min(sourceRange.start, sourceRange.end)))
    const end = Math.max(start, Math.min(source.length, Math.max(sourceRange.start, sourceRange.end)))
    const spliced = plainTextOnly
      ? {
          source: source.slice(0, start) + converted + source.slice(end),
          caret: start + converted.length,
        }
      : spliceMarkdownPaste(source, sourceRange, converted)
    previewSelectionRef.current = null
    setHasPreviewSelection(false)
    livePreviewSourceRef.current = null
    lastPreviewShellRef.current = null
    applyText(spliced.source, spliced.caret, spliced.caret, true)
  }, [
    applyText,
    documentType,
    getActivePreviewRange,
    previewRef,
    previewSelectionRef,
    replaceSelection,
    syncPreviewNodesToSource,
  ])

  const copySelection = useCallback(async () => {
    setClipboardIssue(null)
    const session = captureClipboardSession()
    if (markdownView === 'formatted') {
      const range = getActivePreviewRange()
      const selectedText = range && !range.collapsed ? range.toString() : ''
      if (!selectedText) return
      try {
        if (documentType === 'markdown' && range) {
          const html = serializeRangeToClipboardHtml(range, previewRef.current)
          await writeFormattedClipboardPayload(selectedText, html)
        } else {
          await navigator.clipboard.writeText(selectedText)
        }
      } catch {
        if (isClipboardSessionCurrent(session)) {
          setClipboardIssue(t('errors.clipboard-write-failed'))
        }
      }
      return
    }
    const range = currentSelection()
    if (range.start === range.end) return
    try {
      await navigator.clipboard.writeText(textRef.current.slice(range.start, range.end))
    } catch {
      if (isClipboardSessionCurrent(session)) {
        setClipboardIssue(t('errors.clipboard-write-failed'))
      }
    }
  }, [captureClipboardSession, currentSelection, documentType, getActivePreviewRange, isClipboardSessionCurrent, markdownView, previewRef, t])

  const cutSelection = useCallback(async () => {
    setClipboardIssue(null)
    const session = captureClipboardSession()
    if (markdownView === 'formatted') {
      const range = getActivePreviewRange()
      const selectedText = range && !range.collapsed ? range.toString() : ''
      if (!selectedText) return
      try {
        if (documentType === 'markdown' && range) {
          const html = serializeRangeToClipboardHtml(range, previewRef.current)
          await writeFormattedClipboardPayload(selectedText, html)
        } else {
          await navigator.clipboard.writeText(selectedText)
        }
      } catch {
        if (isClipboardSessionCurrent(session)) {
          setClipboardIssue(t('errors.clipboard-write-failed'))
        }
        return
      }
      if (!isClipboardSessionCurrent(session)) return
      deletePreviewSelection()
      return
    }
    const range = currentSelection()
    if (range.start === range.end) return
    try {
      await navigator.clipboard.writeText(textRef.current.slice(range.start, range.end))
    } catch {
      if (isClipboardSessionCurrent(session)) {
        setClipboardIssue(t('errors.clipboard-write-failed'))
      }
      return
    }
    if (!isClipboardSessionCurrent(session)) return
    replaceSelection('')
  }, [captureClipboardSession, currentSelection, deletePreviewSelection, documentType, getActivePreviewRange, isClipboardSessionCurrent, markdownView, previewRef, replaceSelection, t])

  const deleteSelection = useCallback(() => {
    if (markdownView === 'formatted') {
      deletePreviewSelection()
      return
    }
    replaceSelection('')
  }, [deletePreviewSelection, markdownView, replaceSelection])

  const paste = useCallback(async (options?: { plainTextOnly?: boolean }) => {
    setClipboardIssue(null)
    if (!navigator.clipboard) {
      setClipboardIssue(`${t('errors.clipboard-unavailable')} ${t('menu.pasteHint')}`)
      return
    }
    const session = captureClipboardSession()
    const plainTextOnly = Boolean(options?.plainTextOnly)
    const preferHtml = !plainTextOnly && markdownView === 'formatted' && documentType === 'markdown'
    let html = ''
    let plain = ''
    try {
      if (plainTextOnly) {
        plain = await navigator.clipboard.readText()
        if (!plain && typeof navigator.clipboard.read === 'function') {
          try {
            const items = await navigator.clipboard.read()
            for (const item of items) {
              if (!html && item.types.includes('text/html')) {
                html = await (await item.getType('text/html')).text()
              }
              if (!plain && item.types.includes('text/plain')) {
                plain = await (await item.getType('text/plain')).text()
              }
            }
          } catch {
            // Keep empty plain when optional HTML fallback read is unavailable.
          }
        }
        plain = extractPlainTextFromClipboardPayload({ html, plain })
        html = ''
      } else if (preferHtml && typeof navigator.clipboard.read === 'function') {
        try {
          const items = await navigator.clipboard.read()
          for (const item of items) {
            if (!html && item.types.includes('text/html')) {
              html = await (await item.getType('text/html')).text()
            }
            if (!plain && item.types.includes('text/plain')) {
              plain = await (await item.getType('text/plain')).text()
            }
          }
        } catch {
          plain = await navigator.clipboard.readText()
        }
      } else {
        plain = await navigator.clipboard.readText()
      }
    } catch {
      if (isClipboardSessionCurrent(session)) {
        setClipboardIssue(`${t('errors.clipboard-failed')} ${t('menu.pasteHint')}`)
      }
      return
    }

    if (!isClipboardSessionCurrent(session)) return

    if (markdownView === 'formatted') {
      pasteIntoFormattedView({ html, plain }, undefined, { plainTextOnly })
      return
    }
    replaceSelection(plain.replace(/\r\n/g, '\n').replace(/\r/g, '\n'))
  }, [captureClipboardSession, documentType, isClipboardSessionCurrent, markdownView, pasteIntoFormattedView, replaceSelection, t])

  const wrapInline = useCallback(
    (before: string, after = before) => {
      const range = currentSelection()
      const selected = textRef.current.slice(range.start, range.end)
      const replacement = `${before}${selected}${after}`
      const next = textRef.current.slice(0, range.start) + replacement + textRef.current.slice(range.end)
      const start = range.start + before.length
      const end = start + selected.length
      applyText(next, selected ? start : end, end, true)
    focusSelection(selected ? start : end, end)
    },
    [applyText, currentSelection, focusSelection],
  )

  const insertTable = useCallback((rows: number, columns: number) => {
    const { source, range } = resolveNotepadTableCaret(
      textRef.current, currentSelection(), markdownView === 'formatted' ? previewRef.current : null,
      previewSelectionRef.current, documentType,
    )

    const insertion = insertHtmlTableAtSelection(
      source,
      range.start,
      range.end,
      rows,
      columns,
      'data-notepad-new-table="true"',
    )
    const tableIndex = findTableRegions(insertion.source).findIndex(
      (region) => region.start === insertion.tableStart,
    )
    pendingTableInsertionRef.current = {
      tableIndex: tableIndex >= 0 ? tableIndex : 0,
    }
    previewSelectionRef.current = null
    livePreviewSourceRef.current = null
    lastPreviewShellRef.current = null
    applyText(insertion.source, insertion.caret, insertion.caret, true)
    setMarkdownView('formatted')
  }, [applyText, currentSelection, documentType, markdownView])

  const formatFormattedPreview = useCallback((command: string, link?: { url: string; text: string }): void => {
    const root = previewRef.current
    if (!root) return

    previewSelectionRef.current = formatPreview(root, previewSelectionRef.current, command, link, () => {
      capturePreviewSelection()

      const currentSel = window.getSelection()
      const anchor = currentSel?.anchorNode ? elementForNode(currentSel.anchorNode) : null
      const cell = anchor?.closest?.('th, td') as HTMLTableCellElement | null
      const markdownRegion = anchor?.closest?.('[data-notepad-markdown-region]') as HTMLElement | null
        || root.querySelector<HTMLElement>('[data-notepad-markdown-region]')

      if (documentType === 'markdown' && cell && root.contains(cell)) {
        const table = cell.closest('table') as HTMLTableElement | null
        if (table) syncMarkdownTableToSource(table)
      } else if (documentType === 'markdown' && markdownRegion && root.contains(markdownRegion)) {
        const regionIndex = Number.parseInt(
          markdownRegion.getAttribute('data-notepad-markdown-region') ?? '0',
          10,
        )
        if (Number.isInteger(regionIndex)) {
          const next = replaceMarkdownBodyRegion(
            textRef.current,
            regionIndex,
            serializeMarkdownBodyRegion(markdownRegion),
          )
          if (next !== textRef.current) {
            livePreviewSourceRef.current = next
            lastPreviewShellRef.current = stripTableRegions(next)
            applyText(next, selectionRef.current.start, selectionRef.current.end, true)
          }
        }
      } else if (documentType === 'plain') {
        syncPlainPreviewToSource(true)
      }
    })
  }, [
    applyText,
    capturePreviewSelection,
    documentType,
    syncMarkdownTableToSource,
    syncPlainPreviewToSource,
  ])

  const formatLines = useCallback(
    (command: string) => {
      const range = currentSelection()
      const lineStart = textRef.current.lastIndexOf('\n', Math.max(0, range.start - 1)) + 1
      const nextBreak = textRef.current.indexOf('\n', range.end)
      const lineEnd = nextBreak < 0 ? textRef.current.length : nextBreak
      const lines = textRef.current.slice(lineStart, lineEnd).split('\n')
      const transformed = lines.map((line, index) => formatMarkdownLine(command, line, index)).join('\n')
      const next = textRef.current.slice(0, lineStart) + transformed + textRef.current.slice(lineEnd)
      applyText(next, lineStart, lineStart + transformed.length, true)
      focusSelection(lineStart, lineStart + transformed.length)
    },
    [applyText, currentSelection, focusSelection],
  )

  const formatText = useCallback(
    (command: string) => {
      // 链接通过自定义对话框插入(显示文本 + 地址);确认时再依据当前视图
      // 分发到富文本 createLink/insertHTML 或 Markdown 语法包装。
      if (command === 'link') {
        let selectedText = ''
        if (markdownView === 'formatted') {
          const root = previewRef.current
          const domSelection = window.getSelection()
          const liveRange = domSelection && domSelection.rangeCount > 0 && root
            && rangeInsideRoot(root, domSelection.getRangeAt(0))
            ? domSelection.getRangeAt(0)
            : null
          selectedText = liveRange && !liveRange.collapsed
            ? liveRange.toString()
            : previewSelectionRef.current?.toString() ?? ''
        } else {
          const range = currentSelection()
          selectedText = textRef.current.slice(range.start, range.end)
        }
        setLinkText(selectedText)
        setLinkUrl('')
        setLinkDialogOpen(true)
        return
      }
      if (markdownView === 'formatted') {
        formatFormattedPreview(command)
        return
      }
      // 行内格式(加粗/斜体/下划线/删除线)在语法视图点击时,切换到格式视图
      // 让用户立刻看到真实效果(例如文字上的实线删除线),而不是只插入
      // `~~` 波浪号——纯文本文档甚至没有对应的源码语法可插入。
      if (
        command === 'bold' || command === 'italic'
        || command === 'underline' || command === 'strikethrough'
      ) {
        if (documentType === 'plain') {
          const range = currentSelection()
          if (range.start === range.end) return
          pendingPlainFormatRef.current = { command, start: range.start, end: range.end }
          keepPlainFormattedRef.current = true
          setMarkdownView('formatted')
          return
        }
        if (command === 'bold') wrapInline('**')
        else if (command === 'italic') wrapInline('*')
        else if (command === 'underline') wrapInline('<u>', '</u>')
        else wrapInline('~~')
        setMarkdownView('formatted')
        return
      }
      if (command === 'clear-format') {
        const range = currentSelection()
        if (range.start === range.end) return
        const selected = textRef.current.slice(range.start, range.end)
        const cleared = stripMarkdownLinePrefix(selected)
          .replace(/(\*\*|~~|__)(.*?)\1/g, '$2')
          .replace(/([*_])(.*?)\1/g, '$2')
          .replace(/\[([^\]]+)]\([^)]+\)/g, '$1')
        replaceSelection(cleared, true)
        return
      }
      formatLines(command)
    },
    [currentSelection, documentType, formatFormattedPreview, formatLines, markdownView, replaceSelection, wrapInline],
  )

  const confirmInsertLink = useCallback(() => {
    const rawUrl = linkUrl.trim()
    if (!rawUrl) return
    // Bare domains such as "example.com" default to https; fragment and
    // root-relative links pass through untouched. Explicit schemes outside
    // the http/https/mailto/tel whitelist (javascript:, data:, …) are
    // rejected before they reach the live DOM or markdown (F11).
    const url = /^(?:#|\/)/.test(rawUrl) || /^[a-z][a-z0-9+.-]*:/i.test(rawUrl)
      ? rawUrl
      : `https://${rawUrl}`
    if (!isSafeNotepadLink(url)) {
      void alertDialog(t('notepad.invalidLinkScheme')).catch((cause) => {
        console.warn('[TextEditor] invalidLinkScheme alert failed:', cause)
      })
      return
    }
    const label = linkText.trim()

    if (markdownView === 'formatted') {
      formatFormattedPreview('link', { url, text: label })
    } else {
      const range = currentSelection()
      const selected = textRef.current.slice(range.start, range.end)
      const display = label || selected || url
      // Escape markdown-breaking characters inside the label and URL.
      const safeDisplay = display.replaceAll('[', '\\[').replaceAll(']', '\\]')
      const safeUrl = url.replaceAll('(', '%28').replaceAll(')', '%29').replaceAll(' ', '%20')
      replaceSelection(`[${safeDisplay}](${safeUrl})`)
    }
    setLinkDialogOpen(false)
  }, [currentSelection, formatFormattedPreview, linkText, linkUrl, markdownView, replaceSelection, t])

  const commitTableHistory = useCallback(() => {
    if (tableHistoryTimerRef.current) clearTimeout(tableHistoryTimerRef.current)
    tableHistoryTimerRef.current = null
    const last = history.current
    if (last && last.text === textRef.current) return
    const caret = selectionRef.current
    lastPreviewShellRef.current = stripTableRegions(textRef.current)
    applyText(textRef.current, caret.start, caret.end, true, false)
  }, [applyText])

  const scheduleTableHistoryCommit = useCallback(() => {
    if (tableHistoryTimerRef.current) clearTimeout(tableHistoryTimerRef.current)
    tableHistoryTimerRef.current = setTimeout(commitTableHistory, 450)
  }, [commitTableHistory])

  const readPreviewSourceForTarget = useCallback((target: HTMLElement | null): string | null => {
    const root = previewRef.current
    if (!root) return null
    const cell = target?.closest?.('th, td') as HTMLTableCellElement | null
    const markdownRegion = target?.closest?.(
      '[data-notepad-markdown-region]',
    ) as HTMLElement | null

    if (documentType === 'markdown' && cell && root.contains(cell)) {
      const table = cell.closest('table') as HTMLTableElement | null
      if (!table) return null
      const rawIndex = table.getAttribute('data-notepad-table-index')
      const tableIndex = rawIndex !== null
        ? Number.parseInt(rawIndex, 10)
        : Array.from(root.querySelectorAll('table')).indexOf(table)
      if (tableIndex < 0) return null
      return replaceTableInSource(
        textRef.current,
        tableIndex,
        serializeTableElement(table),
      )
    }
    if (documentType === 'markdown' && markdownRegion && root.contains(markdownRegion)) {
      const regionIndex = Number.parseInt(
        markdownRegion.getAttribute('data-notepad-markdown-region') ?? '',
        10,
      )
      if (!Number.isInteger(regionIndex)) return null
      return replaceMarkdownBodyRegion(
        textRef.current,
        regionIndex,
        serializeMarkdownBodyRegion(markdownRegion),
      )
    }
    if (documentType === 'plain') {
      return serializePlainTextTableDocument(root)
    }
    return null
  }, [documentType, previewRef])

  const handlePreviewCompositionStart = useCallback(() => {
    if (tableHistoryTimerRef.current) {
      commitTableHistory()
    }
    composingRef.current = true
    compositionBaselineRef.current = textRef.current
  }, [commitTableHistory])

  const finishPreviewComposition = useCallback((target: HTMLElement | null) => {
    composingRef.current = false
    const baseline = compositionBaselineRef.current ?? history.current?.text ?? textRef.current
    compositionBaselineRef.current = null
    if (tableHistoryTimerRef.current) {
      clearTimeout(tableHistoryTimerRef.current)
      tableHistoryTimerRef.current = null
    }
    const next = readPreviewSourceForTarget(target) ?? textRef.current
    const caret = selectionRef.current
    if (next !== baseline) {
      livePreviewSourceRef.current = next
      lastPreviewShellRef.current = stripTableRegions(next)
      applyText(next, caret.start, caret.end, true, true, true)
    } else if (next !== textRef.current) {
      livePreviewSourceRef.current = next
      lastPreviewShellRef.current = stripTableRegions(next)
      applyText(next, caret.start, caret.end, false, false, false)
    }
  }, [applyText, history, lastPreviewShellRef, livePreviewSourceRef, readPreviewSourceForTarget])

  const handlePreviewCompositionEnd = useCallback((event: ReactCompositionEvent<HTMLElement>) => {
    finishPreviewComposition(event.target as HTMLElement | null)
  }, [finishPreviewComposition])

  const handlePreviewInput = useCallback((event: ReactFormEvent<HTMLElement>) => {
    const target = event.target as HTMLElement | null
    const nativeComposing = Boolean((event.nativeEvent as InputEvent | undefined)?.isComposing)
    const next = readPreviewSourceForTarget(target)

    if (composingRef.current || nativeComposing) {
      if (!composingRef.current) {
        if (tableHistoryTimerRef.current) {
          commitTableHistory()
        }
        composingRef.current = true
        compositionBaselineRef.current = textRef.current
      }
      if (next !== null && next !== textRef.current) {
        livePreviewSourceRef.current = next
        lastPreviewShellRef.current = stripTableRegions(next)
        const caret = selectionRef.current
        applyText(next, caret.start, caret.end, false, false, false)
      }
      return
    }

    if (next !== null && next === textRef.current && history.current?.text === next) {
      return
    }
    if (next !== null && next !== textRef.current) {
      // The live region already contains this body edit. Mark its new shell
      // as painted so the layout effect preserves the DOM selection/caret.
      livePreviewSourceRef.current = next
      lastPreviewShellRef.current = stripTableRegions(next)
      const caret = selectionRef.current
      applyText(next, caret.start, caret.end, false)
    }
    scheduleTableHistoryCommit()
  }, [
    applyText,
    commitTableHistory,
    history,
    lastPreviewShellRef,
    livePreviewSourceRef,
    readPreviewSourceForTarget,
    scheduleTableHistoryCommit,
  ])

  const handlePreviewKeyDown = useNotepadTableKeyboard({
    previewRef, selectedTableRef, tableDragCandidateRef, commitTableHistory, rowInsertTargetRef,
    documentType, syncMarkdownTableToSource, syncPlainPreviewToSource, scheduleTableHistoryCommit,
    textRef, livePreviewSourceRef, lastPreviewShellRef, applyText, setMarkdownView, textareaRef,
    activeSpellCheck, selectionRef
  })

  /**
   * Ctrl+左键点击链接：打开链接（参照 Windows 记事本行为）。
   * 不支持的链接类型提示"无法打开链接，记事本不支持此链接功能"。
   */
  const handleLinkCtrlClick = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    if (!event.ctrlKey && !event.metaKey) return
    if (event.button !== 0) return
    const target = event.target as HTMLElement | null
    const anchor = target?.closest?.('a[href]') as HTMLAnchorElement | null
    if (!anchor) return
    const href = anchor.getAttribute('href') ?? ''
    if (!href) return

    event.preventDefault()
    event.stopPropagation()

    // 只支持 http/https/mailto 等常见外部链接；锚点/相对路径提示不支持
    const isSupported = /^(https?:|mailto:|tel:)/i.test(href)
    if (!isSupported) {
      // 参照 Windows 记事本：不支持的链接给出明确提示
      const message = documentType === 'plain'
        ? '无法打开链接，记事本不支持此链接功能'
        : '无法打开链接，记事本不支持此链接功能'
      void alertDialog(message).catch((cause) => {
        console.warn('[TextEditor] unsupported link alert failed:', cause)
      })
      return
    }

    try {
      window.open(href, '_blank', 'noopener,noreferrer')
    } catch {
      void alertDialog('无法打开链接，记事本不支持此链接功能').catch((cause) => {
        console.warn('[TextEditor] open link alert failed:', cause)
      })
    }
  }, [documentType])

  const { handlePreviewMouseDown,handlePreviewMouseMove,handlePreviewMouseUp }=useNotepadPointerSelection({
    handleLinkCtrlClick, previewRef, selectedTableRef, tableDragCandidateRef, rowInsertTargetRef,
    documentType
  })

  const handlePreviewPaste = useCallback((event: ReactClipboardEvent<HTMLElement>) => {
    const target = event.target as HTMLElement | null
    const editable = target?.closest?.(
      'th, td, [data-notepad-text-region], [data-notepad-markdown-region]',
    )
    const root = previewRef.current
    if (!editable || !root?.contains(editable)) return
    event.preventDefault()
    setClipboardIssue(null)

    const plain = event.clipboardData.getData('text/plain').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
    const html = event.clipboardData.getData('text/html')
    const activeRange = getActivePreviewRange()
    const startAnchor = activeRange ? elementForNode(activeRange.startContainer) : target
    const endAnchor = activeRange ? elementForNode(activeRange.endContainer) : target
    const startCell = startAnchor?.closest?.('th, td') ?? null
    const endCell = endAnchor?.closest?.('th, td') ?? null
    const startRegion = startAnchor?.closest?.('[data-notepad-markdown-region]') ?? null
    const endRegion = endAnchor?.closest?.('[data-notepad-markdown-region]') ?? null
    const inSingleCell = Boolean(startCell && endCell && startCell === endCell)
    const inSingleRegion = Boolean(startRegion && endRegion && startRegion === endRegion)

    if (documentType === 'markdown' && !inSingleCell) {
      if (!inSingleRegion || html.trim()) {
        pasteIntoFormattedView({ html, plain }, activeRange)
        return
      }
    }

    const textToInsert = extractPlainTextFromClipboardPayload({ html, plain })
    if (!textToInsert) return
    document.execCommand('insertText', false, textToInsert)
  }, [documentType, getActivePreviewRange, pasteIntoFormattedView, previewRef])

  const handlePreviewBlur = useCallback((event: ReactFocusEvent<HTMLElement>) => {
    if (composingRef.current) {
      finishPreviewComposition(event.target as HTMLElement | null)
    }
    const next = event.relatedTarget as Node | null
    if (next && previewRef.current?.contains(next) && (next as HTMLElement).closest?.('th, td')) {
      return
    }
    commitTableHistory()
  }, [commitTableHistory, finishPreviewComposition])

  const insertTimeDate = useCallback(() => {
    const now = new Date()
    const date = new Intl.DateTimeFormat(language, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now)
    const time = new Intl.DateTimeFormat(language, {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(now)
    replaceSelection(`${time} ${date}`)
  }, [language, replaceSelection])

  const openBing = useCallback(() => {
    let query = ''
    if (markdownView === 'formatted') {
      const range = getActivePreviewRange()
      query = (range && !range.collapsed ? range.toString() : '').trim()
    } else {
      const range = currentSelection()
      query = textRef.current.slice(range.start, range.end).trim()
    }
    if (!query) return
    window.open(`${BING_SEARCH_URL}${encodeURIComponent(query)}`, '_blank', 'noopener')
  }, [currentSelection, getActivePreviewRange, markdownView])

  const goToRequestedLine = useCallback(() => {
    const requested = Math.max(1, Math.min(countLines(textRef.current), Number(goToLine) || 1))
    const offset = getLineOffset(textRef.current, requested)
    setGoToOpen(false)
    focusSelection(offset)
  }, [focusSelection, goToLine])

  const printDocument = useCallback(() => {
    setPageSetupOpen(false)
    printControllerRef.current?.triggerPrint()
  }, [])

  const requestSaveAs = useCallback(() => {
    setSaveAsEncoding(encodingRef.current)
    setSaveAsLineEnding(lineEndingRef.current)
    setSaveAsOpen(true)
  }, [])

  const confirmSaveAs = useCallback(async () => {
    setSaveAsOpen(false)
    await saveDocument(true, { encoding: saveAsEncoding, lineEnding: saveAsLineEnding })
  }, [saveAsEncoding, saveAsLineEnding, saveDocument])

  const switchTabByOffset = useCallback((offset: 1 | -1) => {
    commitCurrentTab()
    const currentIndex = tabsRef.current.findIndex((tab) => tab.id === activeTabIdRef.current)
    const nextIndex = (currentIndex + offset + tabsRef.current.length) % tabsRef.current.length
    const next = tabsRef.current[nextIndex]
    if (next) {
      activeTabIdRef.current = next.id
      setActiveTabId(next.id)
      restoreTab(next)
    }
  }, [commitCurrentTab, restoreTab])

  /** Office-common actions → local notepad implementations (shared catalog chords). */
  const officeHandlers = useMemo<ShortcutHandlerMap>(() => {
    const isTextareaFocused = () => document.activeElement === textareaRef.current
    const isPreviewFocused = () => {
      const root = previewRef.current
      const active = document.activeElement
      return Boolean(root && active instanceof Node && root.contains(active))
    }
    const isOtherEditableFocused = () => {
      const active = document.activeElement
      if (!(active instanceof HTMLElement)) return false
      const editable = active instanceof HTMLInputElement
        || active instanceof HTMLTextAreaElement
        || active instanceof HTMLSelectElement
        || active.isContentEditable
      return editable && !isTextareaFocused() && !isPreviewFocused()
    }
    return {
      new: () => newDocument(),
      newWindow: () => { void desktopApi.app.newWindow() },
      newMarkdown: () => newMarkdownDocument(),
      open: () => { void openDocument() },
      save: () => { void userSave(() => saveDocument(false)) },
      saveAs: () => requestSaveAs(),
      saveAll: () => { void userSave(saveAllDocuments) },
      print: () => printDocument(),
      close: () => {
        if (onShellCloseTab) onShellCloseTab()
        else closeDocument()
      },
      closeWindow: () => closeWindow(),
      exit: () => exitApplication(),
      undo: () => {
        if (isOtherEditableFocused()) return false
        commitTableHistory()
        undo()
      },
      redo: () => {
        if (isOtherEditableFocused()) return false
        commitTableHistory()
        redo()
      },
      cut: (invocation) => {
        if (invocation?.source !== 'menu' || isOtherEditableFocused()) return false
        void cutSelection()
      },
      copy: (invocation) => {
        if (invocation?.source !== 'menu' || isOtherEditableFocused()) return false
        void copySelection()
      },
      paste: (invocation) => {
        if (invocation?.source !== 'menu' || isOtherEditableFocused()) return false
        void paste()
      },
      pasteTextOnly: () => {
        if (isOtherEditableFocused()) return false
        void paste({ plainTextOnly: true })
        return true
      },
      delete: () => {
        if (!isTextareaFocused()) return false
        const range = currentSelection()
        if (range.start === range.end) return false
        replaceSelection('')
      },
      selectAll: () => {
        if (!isTextareaFocused()) return false
        focusSelection(0, textRef.current.length)
      },
      find: () => openFind(false),
      findNext: () => navigateFind(1),
      findPrevious: () => navigateFind(-1),
      replace: () => openFind(true),
      goTo: () => {
        setGoToLine(String(getCursorPosition(textRef.current, currentSelection().start).line))
        setGoToOpen(true)
      },
      bold: () => {
        if (isOtherEditableFocused()) return false
        formatText('bold')
      },
      italic: () => {
        if (isOtherEditableFocused()) return false
        formatText('italic')
      },
      underline: () => {
        if (isOtherEditableFocused()) return false
        formatText('underline')
      },
      strikethrough: () => {
        if (isOtherEditableFocused()) return false
        formatText('strikethrough')
      },
      hyperlink: () => {
        if (isOtherEditableFocused()) return false
        formatText('link')
      },
      clearFormat: () => {
        if (isOtherEditableFocused()) return false
        formatText('clear-format')
      },
      fontDialog: () => setSettingsOpen(true),
      zoomIn: () => {
        if (!settingsOpenRef.current) zoomIn()
      },
      zoomOut: () => {
        if (!settingsOpenRef.current) zoomOut()
      },
      zoomReset: () => {
        if (!settingsOpenRef.current) zoomReset()
      },
      timeDate: () => {
        if (isOtherEditableFocused() || isPreviewFocused()) return false
        insertTimeDate()
      },
      nextTab: () => {
        if (onShellNextTab) onShellNextTab()
        else switchTabByOffset(1)
      },
      previousTab: () => {
        if (onShellPreviousTab) onShellPreviousTab()
        else switchTabByOffset(-1)
      },
      help: () => {
        window.open(OFFICE_HELP_URL, '_blank', 'noopener')
      },
    }
  }, [
    closeDocument,
    closeWindow,
    commitTableHistory,
    copySelection,
    currentSelection,
    cutSelection,
    exitApplication,
    focusSelection,
    formatText,
    insertTimeDate,
    navigateFind,
    newDocument,
    newMarkdownDocument,
    onShellCloseTab,
    onShellNextTab,
    onShellPreviousTab,
    openDocument,
    openFind,
    paste,
    previewRef,
    printDocument,
    redo,
    replaceSelection,
    requestSaveAs,
    saveAllDocuments,
    userSave,
    saveDocument,
    switchTabByOffset,
    undo,
    zoomIn,
    zoomOut,
    zoomReset,
  ])

  useOfficeShortcuts('text', officeHandlers, true)

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (isImeComposing(event)) return
    // Office chords are handled by the shared global dispatcher.
    // Keep only notepad-local UI keys here.
    if (event.key === 'Escape') {
      if (findOpen) closeFind()
      else if (goToOpen) setGoToOpen(false)
      else if (pageSetupOpen) setPageSetupOpen(false)
      else if (saveAsOpen) setSaveAsOpen(false)
      else if (linkDialogOpen) setLinkDialogOpen(false)
      return
    }
  }

  useNotepadPreviewProjection({
    preview: previewState, textareaRef, textRef, selectionRef, documentType, markdownView, setMarkdownView,
    text, activeSpellCheck, formatFormattedPreview,
  })

  const cursor = useMemo(
    () => getCursorPosition(text, selection.start),
    [selection.start, text],
  )
  const cursorLineRef = useRef(cursor.line)
  cursorLineRef.current = cursor.line

  const handleNewWindow = useCallback(() => {
    void desktopApi.app.newWindow()
  }, [])
  const handleOpen = useCallback(() => {
    void openDocument()
  }, [openDocument])
  const handleOpenRecent = useCallback((path: string) => {
    void openRecentDocument(path)
  }, [openRecentDocument])
  const handleSave = useCallback(() => {
    void userSave(() => saveDocument(false))
  }, [saveDocument, userSave])
  const handleSaveAll = useCallback(() => {
    void userSave(saveAllDocuments)
  }, [saveAllDocuments, userSave])
  const handlePageSetup = useCallback(() => setPageSetupOpen(true), [])
  const handleCut = useCallback(() => {
    void cutSelection()
  }, [cutSelection])
  const handleCopy = useCallback(() => {
    void copySelection()
  }, [copySelection])
  const handlePaste = useCallback(() => {
    void paste()
  }, [paste])
  const handleFind = useCallback(() => openFind(false), [openFind])
  const handleFindNext = useCallback(() => navigateFind(1), [navigateFind])
  const handleFindPrevious = useCallback(() => navigateFind(-1), [navigateFind])
  const handleReplace = useCallback(() => openFind(true), [openFind])
  const handleGoTo = useCallback(() => {
    setGoToLine(String(cursorLineRef.current))
    setGoToOpen(true)
  }, [])
  const handleSelectAll = useCallback(() => {
    focusSelection(0, textRef.current.length)
  }, [focusSelection])
  const handleClearFormat = useCallback(() => {
    formatText('clear-format')
  }, [formatText])
  const handleFont = useCallback(() => {
    setSettingsInitialSection('font')
    setSettingsOpen(true)
  }, [setSettingsOpen])
  const handleSettings = useCallback(() => {
    setSettingsInitialSection(undefined)
    setSettingsOpen(true)
  }, [setSettingsOpen])

  if (error) {
    return (
      <LiveFeedback
        variant="error"
        className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-sm text-destructive"
      >
        <p className="font-medium">{t('notepad.cannotLoadTextFile')}</p>
        <p className="text-xs text-muted-foreground">{displayName}</p>
      </LiveFeedback>
    )
  }

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
        <WaitingText text={t('notepad.loadingTextFile')} />
      </div>
    )
  }

  return (
    <div
      ref={editorRootRef}
      className="relative flex h-full min-h-0 min-w-0 w-full max-w-full flex-1 flex-col overflow-hidden bg-[#f3f3f3] font-['Segoe_UI'] text-[#1f1f1f] dark:bg-[#202020] dark:text-[#f4f4f4]"
      data-testid="text-editor"
      data-notepad-editor
      data-manages-document-zoom
      data-zoom={zoom}
      onKeyDown={handleKeyDown}
    >
      {saveIssue && (
        <div role="alert" data-testid="text-save-error" className="shrink-0 border-b px-3 py-1 text-sm text-destructive">
          {saveIssue.document}: {saveIssue.message}
        </div>
      )}
      {clipboardIssue && (
        <div
          role="alert"
          data-testid="text-clipboard-error"
          className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1 text-sm text-destructive"
        >
          <span>{clipboardIssue}</span>
          <button
            type="button"
            onClick={() => setClipboardIssue(null)}
            aria-label={t('menu.close')}
            data-testid="text-clipboard-error-dismiss"
            className="rounded px-1.5 py-0.5 text-xs hover:bg-black/5 dark:hover:bg-white/10"
          >
            ×
          </button>
        </div>
      )}
      {showTabBar && (
        <DocumentTabBar
          tabs={tabs.map((tab) => ({
            id: tab.id,
            name: tab.name,
            path: tab.path || undefined,
            dirty: tab.dirty,
            kind: 'text',
          }))}
          activeTabId={activeTabId}
          onSelect={switchTab}
          onClose={closeTab}
          onReorder={(orderedIds) => {
            const byId = new Map(tabsRef.current.map((tab) => [tab.id, tab]))
            const next = orderedIds
              .map((id) => byId.get(id))
              .filter((tab): tab is (typeof tabsRef.current)[number] => Boolean(tab))
            for (const tab of tabsRef.current) {
              if (!orderedIds.includes(tab.id)) next.push(tab)
            }
            tabsRef.current = next
            setTabs(next)
          }}
          onNew={newDocument}
          testId="notepad-document-tab-bar"
        />
      )}

      <NotepadCommandBar
        canUndo={canUndo}
        canRedo={canRedo}
        hasSelection={markdownView === 'formatted' ? hasPreviewSelection : selection.end > selection.start}
        wordWrap={wordWrap}
        statusBar={statusBar}
        formattingEnabled={formattingEnabled}
        markdownEnabled={documentType === 'markdown'}
        zoom={zoomPercent}
        recentFiles={recentFiles}
        markdownView={markdownView}
        onNew={newDocument}
        onNewMarkdown={newMarkdownDocument}
        onNewWindow={handleNewWindow}
        onOpen={handleOpen}
        onOpenRecent={handleOpenRecent}
        onSave={handleSave}
        onSaveAs={requestSaveAs}
        onSaveAll={handleSaveAll}
        onPageSetup={handlePageSetup}
        onPrint={printDocument}
        onClose={onShellCloseTab ?? closeDocument}
        onCloseWindow={closeWindow}
        onExit={exitApplication}
        onUndo={undo}
        onRedo={redo}
        onCut={handleCut}
        onCopy={handleCopy}
        onPaste={handlePaste}
        onDelete={deleteSelection}
        onFind={handleFind}
        onFindNext={handleFindNext}
        onFindPrevious={handleFindPrevious}
        onReplace={handleReplace}
        onGoTo={handleGoTo}
        onSelectAll={handleSelectAll}
        onTimeDate={insertTimeDate}
        onClearFormat={handleClearFormat}
        onSearchWeb={openBing}
        onFont={handleFont}
        onToggleWrap={preferences.onWordWrapChange}
        onToggleStatusBar={toggleStatusBar}
        onZoomIn={zoomIn}
        onZoomOut={zoomOut}
        onZoomReset={zoomReset}
        onMarkdownView={setMarkdownView}
        onFormat={formatText}
        onInsertTable={insertTable}
        onSettings={handleSettings}
      />

      {findOpen && (
        <FindBar
          {...findBarProps}
          labels={{
            closeReplaceOptions: t('notepad.closeReplaceOptions'),
            openReplaceOptions: t('notepad.openReplaceOptions'),
            find: t('notepad.find'),
            previous: t('notepad.previous'),
            previousShortcut: t('notepad.previousShortcut'),
            next: t('notepad.next'),
            nextShortcut: t('notepad.nextShortcut'),
            moreOptions: t('notepad.moreOptions'),
            matchCase: t('notepad.matchCase'),
            wrapAround: t('notepad.wrapAround'),
            closeFind: t('notepad.closeFind'),
            replaceWith: t('notepad.replaceWith'),
            replace: t('notepad.replace'),
            replaceAll: t('notepad.replaceAll'),
          }}
        />
      )}

      <div
        ref={editorViewportRef}
        className="relative min-h-0 min-w-0 w-full max-w-full flex-1 self-stretch overflow-hidden bg-white dark:bg-[#1e1e1e]"
        data-testid="text-editor-viewport"
      >
        {markdownView === 'formatted' ? (
          <article
            ref={previewRef}
            className="notepad-markdown-preview absolute inset-0 box-border h-full min-h-0 min-w-0 max-h-full max-w-full overflow-auto bg-white px-5 py-4 text-[#1f1f1f] dark:bg-[#1e1e1e] dark:text-[#f2f2f2]"
            style={{
              inlineSize: 'var(--notepad-content-width, 100%)',
              blockSize: '100%',
              overflowWrap: 'anywhere',
              fontFamily,
              fontSize: `var(--notepad-editor-font-size, ${fontSize * NOTEPAD_FONT_POINT_TO_PIXEL * zoom}px)`,
              fontWeight,
              fontStyle,
              fontStretch: fontStretchValue(fontStretch),
              lineHeight: 1.55,
            }}
            onInput={handlePreviewInput}
            onCompositionStart={handlePreviewCompositionStart}
            onCompositionEnd={handlePreviewCompositionEnd}
            onMouseDown={handlePreviewMouseDown}
            onMouseMove={handlePreviewMouseMove}
            onMouseUp={(event) => {
              handlePreviewMouseUp(event)
              capturePreviewSelection()
            }}
            onKeyDown={handlePreviewKeyDown}
            onKeyUp={capturePreviewSelection}
            onPaste={handlePreviewPaste}
            onBlur={handlePreviewBlur}
            tabIndex={-1}
            aria-label={t('notepad.formattedEditorAria')}
            data-testid="text-editor-formatted-view"
            data-notepad-surface
          />
        ) : (
          <textarea
            ref={textareaRef}
            value={text}
            wrap={wordWrap ? 'soft' : 'off'}
            onChange={handleChange}
            onCompositionStart={handleTextareaCompositionStart}
            onCompositionEnd={handleTextareaCompositionEnd}
            onSelect={syncSelection}
            onClick={syncSelection}
            onKeyUp={syncSelection}
            onBlur={handleTextareaBlur}
            spellCheck={activeSpellCheck}
            autoCorrect={activeSpellCheck && autoCorrect ? 'on' : 'off'}
            className={`absolute inset-0 box-border h-full min-h-0 min-w-0 max-h-full max-w-full resize-none border-0 bg-white px-4 py-3 text-[#1f1f1f] outline-none focus:outline-none focus:ring-0 dark:bg-[#1e1e1e] dark:text-[#f2f2f2] ${wordWrap ? 'whitespace-pre-wrap overflow-x-hidden' : 'whitespace-pre overflow-x-auto'}`}
            style={{
              inlineSize: 'var(--notepad-content-width, 100%)',
              blockSize: '100%',
              overflowWrap: wordWrap ? 'anywhere' : 'normal',
              tabSize: 4,
              fontFamily,
              fontSize: `var(--notepad-editor-font-size, ${fontSize * NOTEPAD_FONT_POINT_TO_PIXEL * zoom}px)`,
              fontWeight,
              fontStyle,
              fontStretch: fontStretchValue(fontStretch),
              lineHeight: 1.55,
            }}
            aria-label={t('notepad.textEditorAria')}
            data-testid="text-editor-input"
            data-notepad-surface
          />
        )}
      </div>

      {statusBar && (
        <div
          className="flex h-8 shrink-0 items-center overflow-hidden border-t border-black/[0.09] bg-[#f3f3f3] text-[12px] text-black/65 dark:border-white/[0.08] dark:bg-[#202020] dark:text-white/65"
          data-testid="text-editor-statusbar"
          data-notepad-statusbar
        >
          <span className="min-w-[96px] flex-[0_1_110px] truncate px-4">{t('notepad.lineColumn', { line: cursor.line, column: cursor.column })}</span>
          <span className="min-w-[64px] flex-[1_1_186px] truncate border-l border-black/10 px-3 dark:border-white/10" title={selection.end > selection.start
            ? t('notepad.selectionCharacterCount', { selected: selection.end - selection.start, total: text.length })
            : t('notepad.characterCount', { count: text.length })}>
            {selection.end > selection.start
              ? t('notepad.selectionCharacterCount', { selected: selection.end - selection.start, total: text.length })
              : t('notepad.characterCount', { count: text.length })}
          </span>
          {documentType === 'markdown' ? (
            <MarkdownViewModeSelect
              view={markdownView}
              formattedLabel={t('notepad.formattedView')}
              syntaxLabel={t('notepad.syntaxView')}
              onChange={(next) => {
                if (next === 'formatted') keepPlainFormattedRef.current = true
                setMarkdownView(next)
              }}
            />
          ) : (
            <span className="min-w-[56px] flex-[1_1_200px] truncate border-l border-black/10 px-3 text-center dark:border-white/10" title={t('notepad.plainText')}>{t('notepad.plainText')}</span>
          )}
          <span ref={zoomStatusRef} className="min-w-[50px] flex-[0_1_68px] truncate border-l border-black/10 px-2 text-center dark:border-white/10">{zoomPercent}%</span>
          <span className="min-w-0 flex-[0.9_1_168px] truncate border-l border-black/10 px-2 text-center dark:border-white/10" title={lineEndingLabel(lineEnding)}>{lineEndingLabel(lineEnding)}</span>
          <span className="min-w-[38px] flex-[0_1_86px] truncate border-l border-black/10 px-2 text-center dark:border-white/10" title={encodingLabel(encoding)}>{encodingLabel(encoding)}</span>
        </div>
      )}

      {goToOpen && (
        <GoToLineDialog
          title={t('notepad.goToLine')}
          cancelLabel={t('agentConfig.cancel')}
          lineNumberLabel={t('notepad.lineNumber')}
          goActionLabel={t('notepad.goToAction')}
          lineRangeText={t('notepad.lineRange', { max: countLines(text) })}
          lineCount={countLines(text)}
          value={goToLine}
          onChange={setGoToLine}
          onClose={() => setGoToOpen(false)}
          onConfirm={goToRequestedLine}
        />
      )}

      {linkDialogOpen && (
        <InsertLinkDialog
          title={t('notepad.link')}
          cancelLabel={t('agentConfig.cancel')}
          displayTextLabel={t('notepad.linkDisplayText')}
          addressLabel={t('notepad.linkAddressLabel')}
          textPlaceholder={t('notepad.linkTextPlaceholder')}
          addressPlaceholder={t('notepad.linkAddressPlaceholder')}
          insertActionLabel={t('notepad.insertLinkAction')}
          linkText={linkText}
          linkUrl={linkUrl}
          onLinkTextChange={setLinkText}
          onLinkUrlChange={setLinkUrl}
          onClose={() => setLinkDialogOpen(false)}
          onSubmit={confirmInsertLink}
        />
      )}

      {pageSetupOpen && (
        <PageSetupDialog
          title={t('notepad.pageSetupTitle')}
          cancelLabel={t('agentConfig.cancel')}
          confirmLabel={t('notepad.confirm')}
          labels={{
            paperSize: t('notepad.paperSize'),
            orientation: t('notepad.orientation'),
            portrait: t('notepad.portrait'),
            landscape: t('notepad.landscape'),
            marginTop: t('notepad.marginTop'),
            marginBottom: t('notepad.marginBottom'),
            marginLeft: t('notepad.marginLeft'),
            marginRight: t('notepad.marginRight'),
            header: t('notepad.header'),
            footer: t('notepad.footer'),
          }}
          pageSetup={pageSetup}
          onChange={setPageSetup}
          onClose={() => setPageSetupOpen(false)}
        />
      )}

      {saveAsOpen && (
        <SaveAsDialog
          title={t('notepad.saveAsTitle')}
          cancelLabel={t('agentConfig.cancel')}
          continueLabel={t('notepad.continue')}
          encodingLabel={t('notepad.encoding')}
          lineEndingLabel={t('notepad.lineEnding')}
          encoding={saveAsEncoding}
          lineEnding={saveAsLineEnding}
          onEncodingChange={setSaveAsEncoding}
          onLineEndingChange={setSaveAsLineEnding}
          onClose={() => setSaveAsOpen(false)}
          onContinue={() => void userSave(confirmSaveAs)}
        />
      )}

      {settingsOpen && (
        <NotepadSettingsPage
          open={settingsOpen}
          initialSection={settingsInitialSection}
          pageRef={settingsPageRef}
          onClose={closeSettings}
          {...font}
          {...preferences}
        />
      )}
      {savePrompt && (
        <SaveConfirmDialog
          isOpen={Boolean(savePrompt)}
          fileName={savePrompt.tab.name}
          filePath={savePrompt.tab.path ?? undefined}
          onSave={handleDialogSave}
          onDontSave={handleDialogDontSave}
          onCancel={handleDialogCancel}
        />
      )}
    </div>
  )
}
