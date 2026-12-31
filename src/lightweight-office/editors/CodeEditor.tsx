import { confirmDialog, desktopApi } from '@/platform'
import { errorMessage } from '@/platform/app-error'
import { releaseDocumentGrant } from '@/platform/grants'
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import * as monaco from '../utils/monaco-core'
import { Bug, ChevronRight, CornerDownRight, CornerUpLeft, FileCode2, MessageSquareCode, MousePointer2, Play, RotateCcw, Send, Square, StepForward, Terminal, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { isImeComposing } from '@/lib/ime'
import { hasOpenModalDialog } from '@/lib/use-modal-dialog'
import { getCodeLanguage } from '@/lib/code-languages'
import { openAgentAssistant } from '@/lib/code-editor-events'
import { useTranslation } from '@/lib/i18n/runtime'
import { WaitingText } from '@/components/ui/animated-ellipsis'
import { LiveFeedback } from '@/components/ui/live-feedback'
import { useAgentStore } from '@/stores/agent.store'
import { handleDebugEvent, useDebugStore } from '@/stores/debug.store'
import { useEditorStore } from '@/stores/editor.store'
import { usePanelStore } from '@/stores/panel.store'
import type { DebugCommand } from '@/types/code'
import type { DocumentEvent } from '@/types/document'
import { documentBridge } from '../agent/document-bridge'
import './code-debug.css'
import { configureMonacoEnvironment } from '../utils/code-monaco-environment'
import { clampCodeFontSize, CODE_FONT_SIZE_DEFAULT, DEBUGGER_EXTENSIONS, decodeSource, escapeRegExp, getDarkTheme, LEGACY_CODE_FONT_SIZE_KEY, NO_BREAKPOINTS } from '../utils/code-editor-constants'
import { invalidatePreparedFileCache, readFileBytes } from '../utils/file-io'
import {
  checkSaveConflict,
  isFileConflictError,
  readFileBaselineStat,
  resolveFileConflictChoice,
  toSaveBaseline,
  toSaveDocumentOptions,
  type FileBaselineStat,
} from '../utils/save-conflict'
import { selectGuardedSaveAsPath } from '../utils/save-as-guard'
import { baseName, isSamePath } from '@/lib/path'
import { registerDocumentZoomOverride } from '@/components/layout/modules/DocumentZoom'
import { isEditable, readClipboardText, showPasteHint } from '@/lib/clipboard-paste'
import { invokeOfficeAction } from '@/lib/office-shortcuts'
import { registerActiveEditorCommands } from '../document-shortcuts'
import { evictCachedCodeModel, isValidUtf8Bytes, readMonacoAlternativeVersionId, useMonacoDocument } from './use-monaco-document'
import { useCodeBreakpointDecorations } from './use-code-breakpoint-decorations'
import { createCodePrintController } from '../code-print'

configureMonacoEnvironment()

export type CodeCommand =
  | 'run'
  | 'definition'
  | 'declaration'
  | 'type-definition'
  | 'implementation'
  | 'references'
  | 'peek'
  | 'all-references'
  | 'all-implementations'
  | 'call-hierarchy'
  | 'type-hierarchy'
  | 'add-chat'
  | 'inline-chat'
  | 'explain'
  | 'review'
  | 'rename'
  | 'change-all'
  | 'refactor'
  | 'source-action'
  | 'cut'
  | 'copy'
  | 'paste'

interface CodeEditorProps {
  filePath: string
  onReady: () => void
  onDirty: () => void
  onDirtyChange?: (dirty: boolean) => void
  onSaveSuccess: (savedPath?: string) => void
  onRegisterSave: (save: (() => Promise<void>) | null) => void
  onRegisterPrint?: (print: (() => void) | null) => void
  onShellNextTab?: () => void
  onShellPreviousTab?: () => void
  onShellCloseTab?: () => void
}

export function CodeEditor({
  filePath,
  onReady,
  onDirty,
  onDirtyChange,
  onSaveSuccess,
  onRegisterSave,
  onRegisterPrint,
  onShellNextTab,
  onShellPreviousTab,
  onShellCloseTab,
}: CodeEditorProps) {
  const { t } = useTranslation()
  const language = useMemo(() => getCodeLanguage(filePath), [filePath])
  const rootRef = useRef<HTMLDivElement>(null)
  const editorHostRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  const modelRef = useRef<monaco.editor.ITextModel | null>(null)
  const onDirtyRef = useRef(onDirty)
  const onDirtyChangeRef = useRef(onDirtyChange)
  const onReadyRef = useRef(onReady)
  const onShellNextTabRef = useRef(onShellNextTab)
  const onShellPreviousTabRef = useRef(onShellPreviousTab)
  const onShellCloseTabRef = useRef(onShellCloseTab)
  const decorationsRef = useRef<monaco.editor.IEditorDecorationsCollection | null>(null)
  // Tracks the file currently mounted so an async save resolving after a file
  // switch/unmount cannot mark the wrong document clean.
  const filePathRef = useRef(filePath)
  const unmountedRef = useRef(false)
  const runRequestSeqRef = useRef(0)
  // True when the loaded bytes are not valid UTF-8; we then refuse to overwrite
  // (re-encoding as UTF-8 would irreversibly corrupt the file).
  const nonUtf8Ref = useRef(false)
  const baselineStatRef = useRef<FileBaselineStat | null>(null)
  const suppressDirtyRef = useRef(false)
  const savedAlternativeVersionIdRef = useRef<number | null>(null)
  const saveChainRef = useRef<Promise<unknown>>(Promise.resolve())
  const setCurrentFile = useEditorStore((state) => state.setCurrentFile)
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading')
  const [fontSize, setFontSize] = useState(CODE_FONT_SIZE_DEFAULT)
  const [isRunning, setIsRunning] = useState(false)
  const [status, setStatus] = useState('')
  const [cursor, setCursor] = useState({ line: 1, column: 1 })
  const [agentCursor, setAgentCursor] = useState<{ x: number; y: number; label: string } | null>(null)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null)
  const [inlineChatOpen, setInlineChatOpen] = useState(false)
  const [inlineInstruction, setInlineInstruction] = useState('')

  const debugStatus = useDebugStore((s) => s.status)
  const fileBreakpoints = useDebugStore((s) => {
    if (!filePath) return undefined
    if (s.breakpoints[filePath]) return s.breakpoints[filePath]
    const matchedKey = Object.keys(s.breakpoints).find((key) => isSamePath(key, filePath))
    return matchedKey ? s.breakpoints[matchedKey] : undefined
  })
  const debugBreakpoints = fileBreakpoints ?? NO_BREAKPOINTS
  const debugCurrentFile = useDebugStore((s) => s.currentFile)
  const debugCurrentLine = useDebugStore((s) => s.currentLine)
  const pendingNavigation = usePanelStore((s) => s.pendingNavigation)

  onDirtyRef.current = onDirty
  onDirtyChangeRef.current = onDirtyChange
  onReadyRef.current = onReady
  onShellNextTabRef.current = onShellNextTab
  onShellPreviousTabRef.current = onShellPreviousTab
  onShellCloseTabRef.current = onShellCloseTab
  filePathRef.current = filePath

  const debuggable = Boolean(language?.runnable && language?.language === 'javascript'
    || language?.runnable && language?.language === 'typescript'
    || language?.runnable && language?.language === 'python'
    || DEBUGGER_EXTENSIONS.has(filePath.split('.').pop()?.toLowerCase() ?? ''))
  const debugging = debugStatus !== 'idle'
  const paused = debugStatus === 'paused'

  const [hintVisible, setHintVisible] = useState(false)
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const showHint = useCallback(() => {
    setHintVisible(true)
    if (hintTimerRef.current) clearTimeout(hintTimerRef.current)
    hintTimerRef.current = setTimeout(() => setHintVisible(false), 900)
  }, [])

  const changeFontSize = useCallback((delta: number) => {
    setFontSize((previous) => {
      const next = clampCodeFontSize(previous + delta)
      if (next !== previous) showHint()
      return next
    })
  }, [showHint])

  const resetFontSize = useCallback(() => {
    setFontSize(CODE_FONT_SIZE_DEFAULT)
    showHint()
  }, [showHint])

  // 菜单缩放桥：代码编辑器自管字号（data-manages-document-zoom）。
  useEffect(
    () => registerDocumentZoomOverride({
      zoomIn: () => changeFontSize(1),
      zoomOut: () => changeFontSize(-1),
      zoomReset: resetFontSize,
    }),
    [changeFontSize, resetFontSize],
  )

  useEffect(() => {
    return () => {
      if (hintTimerRef.current) clearTimeout(hintTimerRef.current)
    }
  }, [])

  useEffect(() => {
    setFontSize(CODE_FONT_SIZE_DEFAULT)
    runRequestSeqRef.current += 1
    setIsRunning(false)
    return () => {
      runRequestSeqRef.current += 1
    }
  }, [filePath])

  useEffect(() => {
    try {
      localStorage.removeItem(LEGACY_CODE_FONT_SIZE_KEY)
    } catch {
      // ignore
    }
  }, [])

  const saveCurrent = useCallback((): Promise<void> => {
    const requestedPath = filePathRef.current
    const save = saveChainRef.current.then(async () => {
      if (unmountedRef.current || !isSamePath(filePathRef.current, requestedPath)) return
      const model = modelRef.current
      if (!model) return
      const targetPath = requestedPath
      // Fail closed: never re-encode and overwrite a file that is not valid UTF-8.
      if (nonUtf8Ref.current) {
        console.warn('[CodeEditor] Refusing to overwrite non-UTF-8 file:', targetPath)
        setStatus(t('recentFiles.errorOperationFailed'))
        throw new Error('Cannot save non-UTF-8 file without risking corruption')
      }
      const isStillCurrent = () => !unmountedRef.current
        && isSamePath(filePathRef.current, targetPath)
        && modelRef.current === model

      let writePath = targetPath
      let cancelledSaveAs = false
      const reloadCodeFromDisk = async (): Promise<void> => {
        invalidatePreparedFileCache(targetPath)
        evictCachedCodeModel(targetPath)
        const statPromise = readFileBaselineStat(targetPath, (path) => desktopApi.files.stat(path))
        const bytes = await readFileBytes(targetPath)
        const nextStat = await statPromise
        if (!isStillCurrent()) {
          return
        }
        const nextNonUtf8 = !isValidUtf8Bytes(bytes)
        const nextText = decodeSource(bytes)
        nonUtf8Ref.current = nextNonUtf8
        baselineStatRef.current = nextStat
        suppressDirtyRef.current = true
        try {
          model.setValue(nextText)
        } finally {
          suppressDirtyRef.current = false
        }
        savedAlternativeVersionIdRef.current = readMonacoAlternativeVersionId(model)
        documentBridge.setPlainText(nextText, targetPath, 'system')
        onSaveSuccess()
      }
      let forceOverwrite = false
      let acquiredSaveAsPath: string | null = null
      let promotedSaveAsPath = false
      try {
        if (targetPath) {
          const decision = await checkSaveConflict({
            filePath: targetPath,
            baseline: baselineStatRef.current,
            stat: (path) => desktopApi.files.stat(path),
            confirm: (message) => confirmDialog(message),
            conflictMessage: t('appShell.externalSaveConflict'),
          })
          if (!isStillCurrent()) return
          if (decision === 'cancel') {
            cancelledSaveAs = true
            throw new Error(t('errors.cancelled'))
          }
          if (decision === 'reload') {
            await reloadCodeFromDisk()
            return
          }
          if (decision === 'overwrite') {
            forceOverwrite = true
          }
          if (decision === 'save-as') {
            const defaultName = baseName(targetPath) || 'file.txt'
            const selected = await selectGuardedSaveAsPath(defaultName, targetPath)
            if (selected && !isSamePath(selected, targetPath)) {
              acquiredSaveAsPath = selected
            }
            if (!selected || !isStillCurrent()) {
              cancelledSaveAs = true
              throw new Error(t('errors.cancelled'))
            }
            writePath = selected
          }
        }

        const savedValue = model.getValue()
        const savedVersionId = readMonacoAlternativeVersionId(model)
        const isOriginalTarget = isSamePath(writePath, targetPath)
        const expectedBaseline = !forceOverwrite && isOriginalTarget
          ? toSaveBaseline(baselineStatRef.current)
          : undefined
        try {
          await desktopApi.documents.saveText(
            writePath,
            savedValue,
            'utf-8',
            toSaveDocumentOptions(expectedBaseline, forceOverwrite),
          )
        } catch (error) {
          if (!isFileConflictError(error) || !isOriginalTarget) {
            throw error
          }
          const choice = await resolveFileConflictChoice({
            fileName: baseName(targetPath),
            filePath: targetPath,
            confirm: (message) => confirmDialog(message),
            conflictMessage: t('appShell.externalSaveConflict'),
          })
          if (!isStillCurrent()) {
            return
          }
          if (choice === 'overwrite') {
            await desktopApi.documents.saveText(writePath, savedValue, 'utf-8', { forceOverwrite: true })
          } else if (choice === 'reload') {
            await reloadCodeFromDisk()
            return
          } else if (choice === 'save-as') {
            const defaultName = baseName(targetPath) || 'file.txt'
            const selected = await selectGuardedSaveAsPath(defaultName, targetPath)
            if (selected && !isSamePath(selected, targetPath)) {
              acquiredSaveAsPath = selected
            }
            if (!selected || !isStillCurrent()) {
              cancelledSaveAs = true
              throw new Error(t('errors.cancelled'))
            }
            writePath = selected
            const saveAsExpectedBaseline = isSamePath(writePath, targetPath)
              ? toSaveBaseline(baselineStatRef.current)
              : undefined
            await desktopApi.documents.saveText(
              writePath,
              savedValue,
              'utf-8',
              saveAsExpectedBaseline ? { expectedBaseline: saveAsExpectedBaseline } : undefined,
            )
          } else {
            cancelledSaveAs = true
            throw new Error(t('errors.cancelled'))
          }
        }
        invalidatePreparedFileCache(writePath)
        const nextBaseline = await readFileBaselineStat(writePath, (path) => desktopApi.files.stat(path))

        // Only report success if we are still mounted on the same file and no
        // newer edits arrived while the disk write was in flight.
        if (unmountedRef.current || !isSamePath(filePathRef.current, targetPath)) return
        const isSaveAs = !isSamePath(writePath, targetPath)
        if (modelRef.current !== model || model.getValue() !== savedValue) {
          if (!isSaveAs) {
            baselineStatRef.current = nextBaseline
            savedAlternativeVersionIdRef.current = savedVersionId
          }
          onDirtyRef.current()
          return
        }
        baselineStatRef.current = nextBaseline
        savedAlternativeVersionIdRef.current = savedVersionId
        if (isSaveAs) {
          promotedSaveAsPath = true
          onSaveSuccess(writePath)
          setCurrentFile(writePath, baseName(writePath))
          return
        }
        onSaveSuccess()
      } catch (error) {
        if (!cancelledSaveAs && !unmountedRef.current && isSamePath(filePathRef.current, targetPath)) {
          setStatus(t('recentFiles.errorOperationFailed'))
        }
        throw error
      } finally {
        if (acquiredSaveAsPath && !promotedSaveAsPath && !isSamePath(filePathRef.current, acquiredSaveAsPath)) {
          releaseDocumentGrant(acquiredSaveAsPath)
        }
      }
    })
    // Failure belongs to the individual caller and must not block the next save.
    saveChainRef.current = save.catch(() => undefined)
    return save
  }, [onSaveSuccess, setCurrentFile, t])

  const saveAsCurrent = useCallback((): Promise<void> => {
    const requestedPath = filePathRef.current
    const saveAs = saveChainRef.current.then(async () => {
      const model = modelRef.current
      if (!model || unmountedRef.current || !isSamePath(filePathRef.current, requestedPath)) return
      // Fail closed: preserve non-UTF-8 save protection on Save As as well.
      if (nonUtf8Ref.current) {
        console.warn('[CodeEditor] Refusing to save non-UTF-8 file:', requestedPath)
        setStatus(t('recentFiles.errorOperationFailed'))
        throw new Error('Cannot save non-UTF-8 file without risking corruption')
      }
      const isStillCurrent = () => !unmountedRef.current
        && isSamePath(filePathRef.current, requestedPath)
        && modelRef.current === model

      try {
        const defaultName = baseName(requestedPath) || 'file.txt'
        const selected = await selectGuardedSaveAsPath(defaultName, requestedPath)
        if (!selected || !isStillCurrent()) {
          if (selected && !isSamePath(selected, requestedPath) && !isSamePath(filePathRef.current, selected)) {
            releaseDocumentGrant(selected)
          }
          throw new Error(t('errors.cancelled'))
        }
        const writePath = selected
        const savedValue = model.getValue()
        const savedVersionId = readMonacoAlternativeVersionId(model)
        await desktopApi.documents.saveText(writePath, savedValue, 'utf-8')
        invalidatePreparedFileCache(writePath)
        const nextBaseline = await readFileBaselineStat(writePath, (path) => desktopApi.files.stat(path))

        const isDifferentPath = !isSamePath(writePath, requestedPath)
        if (unmountedRef.current || !isSamePath(filePathRef.current, requestedPath)) {
          if (isDifferentPath && !isSamePath(filePathRef.current, writePath)) {
            releaseDocumentGrant(writePath)
          }
          return
        }
        if (isDifferentPath) {
          if (modelRef.current !== model || model.getValue() !== savedValue) {
            onDirtyRef.current()
            releaseDocumentGrant(writePath)
            setStatus(t('codeEditor.saveAsKeptEdits', { name: baseName(writePath) }))
            return
          }
          baselineStatRef.current = nextBaseline
          savedAlternativeVersionIdRef.current = savedVersionId
          onSaveSuccess(writePath)
          setCurrentFile(writePath, baseName(writePath))
          return
        }
        baselineStatRef.current = nextBaseline
        savedAlternativeVersionIdRef.current = savedVersionId
        if (modelRef.current !== model || model.getValue() !== savedValue) {
          onDirtyRef.current()
          return
        }
        onSaveSuccess()
      } catch (error) {
        if (error instanceof Error && error.message === t('errors.cancelled')) {
          throw error
        }
        if (!unmountedRef.current && isSamePath(filePathRef.current, requestedPath)) {
          setStatus(t('recentFiles.errorOperationFailed'))
        }
        throw error
      }
    })
    saveChainRef.current = saveAs.catch(() => undefined)
    return saveAs
  }, [onSaveSuccess, setCurrentFile, t])

  useEffect(() => {
    onRegisterSave(saveCurrent)
    return () => onRegisterSave(null)
  }, [onRegisterSave, saveCurrent])

  useEffect(() => {
    const isExternalEditableFocused = () => {
      const active = document.activeElement
      if (!(active instanceof Element) || !isEditable(active)) return false
      return !active.closest('[data-code-editor-root], .monaco-editor')
    }
    return registerActiveEditorCommands({
      saveAs: saveAsCurrent,
      undo: () => {
        if (isExternalEditableFocused()) return false
        const editor = editorRef.current
        if (!editor) return false
        editor.focus()
        editor.trigger('menu', 'undo', null)
        return true
      },
      redo: () => {
        if (isExternalEditableFocused()) return false
        const editor = editorRef.current
        if (!editor) return false
        editor.focus()
        editor.trigger('menu', 'redo', null)
        return true
      },
      selectAll: () => {
        if (isExternalEditableFocused()) return false
        const editor = editorRef.current
        const model = modelRef.current
        if (!editor || !model) return false
        editor.focus()
        const action = editor.getAction('editor.action.selectAll')
        if (action?.isSupported()) {
          void action.run()
        } else {
          editor.setSelection(model.getFullModelRange())
        }
        return true
      },
      copy: () => {
        if (isExternalEditableFocused()) return false
        const editor = editorRef.current
        const model = modelRef.current
        if (!editor || !model) return false
        editor.focus()
        const selection = editor.getSelection()
        const selectedText = selection && !selection.isEmpty() ? model.getValueInRange(selection) : ''
        const action = editor.getAction('editor.action.clipboardCopyAction')
        if (action?.isSupported()) {
          void action.run()
        } else {
          editor.trigger('menu', 'editor.action.clipboardCopyAction', null)
        }
        if (selectedText && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(selectedText).catch(() => undefined)
        }
        return true
      },
      cut: () => {
        if (isExternalEditableFocused()) return false
        const editor = editorRef.current
        const model = modelRef.current
        if (!editor || !model) return false
        editor.focus()
        const selection = editor.getSelection()
        const selectedText = selection && !selection.isEmpty() ? model.getValueInRange(selection) : ''
        if (selectedText && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(selectedText).catch(() => undefined)
        }
        const versionBefore = model.getAlternativeVersionId()
        const action = editor.getAction('editor.action.clipboardCutAction')
        if (action?.isSupported()) {
          void Promise.resolve(action.run()).then(() => {
            const currentSelection = editor.getSelection()
            if (
              selection
              && !selection.isEmpty()
              && editorRef.current === editor
              && modelRef.current === model
              && !model.isDisposed()
              && !editor.getOption(monaco.editor.EditorOption.readOnly)
              && currentSelection
              && currentSelection.equalsSelection(selection)
              && model.getAlternativeVersionId() === versionBefore
            ) {
              editor.executeEdits('menu', [{ range: selection, text: '', forceMoveMarkers: true }])
            }
          })
        } else if (selection && !selection.isEmpty()) {
          editor.executeEdits('menu', [{ range: selection, text: '', forceMoveMarkers: true }])
        } else {
          editor.trigger('menu', 'editor.action.clipboardCutAction', null)
        }
        return true
      },
      paste: (invocation) => {
        if (isExternalEditableFocused()) return false
        const editor = editorRef.current
        if (!editor) return false
        editor.focus()
        return (async () => {
          const read = await readClipboardText()
          if (read.ok) {
            if (read.text.length > 0 && editorRef.current === editor) {
              editor.trigger('menu', 'paste', { text: read.text })
            }
            return
          }
          const action = editor.getAction('editor.action.clipboardPasteAction')
          if (action?.isSupported()) {
            await action.run()
            return
          }
          showPasteHint(invocation?.pasteHint ?? 'Press Ctrl+V to paste')
        })()
      },
    })
  }, [saveAsCurrent])

  const getWordAtCursor = useCallback(() => {
    const editor = editorRef.current
    const model = modelRef.current
    const position = editor?.getPosition()
    if (!editor || !model || !position) return null
    const word = model.getWordAtPosition(position)
    return word ? { value: word.word, range: new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn) } : null
  }, [])

  const navigateTo = useCallback((line: number, column: number) => {
    const editor = editorRef.current
    if (!editor) return
    editor.setPosition({ lineNumber: line, column })
    editor.revealLineInCenter(line)
    editor.focus()
  }, [])

  useEffect(() => {
    if (!pendingNavigation) return
    const { line, column, file } = pendingNavigation
    if (file && !isSamePath(file, filePath)) return
    navigateTo(line, column)
  }, [pendingNavigation, filePath, navigateTo])

  const fileDefinition = useCallback((): boolean => {
    const model = modelRef.current
    const symbol = getWordAtCursor()
    if (!model || !symbol) {
      setStatus(t('codeEditor.symbolNotFound'))
      return false
    }

    const escaped = escapeRegExp(symbol.value)
    const declaration = new RegExp(
      `\\b(?:class|interface|enum|struct|type|namespace|module|function|def|fn|func|sub|const|let|var|val|void|int|long|short|float|double|bool|boolean|string|char|auto)\\s+${escaped}\\b`,
    )
    const callable = new RegExp(`\\b${escaped}\\s*\\([^;]*\\)\\s*(?:\\{|=>|:)`)
    const lines = model.getLinesContent()
    for (let index = 0; index < lines.length; index += 1) {
      if (!declaration.test(lines[index]) && !callable.test(lines[index])) continue
      const column = lines[index].search(new RegExp(`\\b${escaped}\\b`)) + 1
      navigateTo(index + 1, Math.max(1, column))
      return true
    }
    setStatus(t('codeEditor.symbolNotFound'))
    return false
  }, [getWordAtCursor, navigateTo, t])

  const collectReferences = useCallback((): boolean => {
    const model = modelRef.current
    const symbol = getWordAtCursor()
    if (!model || !symbol) {
      setStatus(t('codeEditor.symbolNotFound'))
      return false
    }
    const matches = model.findMatches(symbol.value, false, false, true, null, false, 500)
    const items = matches.map((match) => ({
      line: match.range.startLineNumber,
      column: match.range.startColumn,
      preview: model.getLineContent(match.range.startLineNumber).trim(),
    }))
    usePanelStore.getState().setReferences(symbol.value, items)
    setStatus(t('codeEditor.referencesFound', { count: items.length, symbol: symbol.value }))
    return items.length > 0
  }, [getWordAtCursor, t])

  const runAction = useCallback(async (actionId: string): Promise<boolean> => {
    const action = editorRef.current?.getAction(actionId)
    if (!action?.isSupported()) return false
    await action.run()
    return true
  }, [])

  const sendCodeToChat = useCallback((prompt: string, includeWholeFile = false) => {
    const editor = editorRef.current
    const model = modelRef.current
    const state = useAgentStore.getState()
    if (!editor || !model) return
    if (!state.activeAgentId) {
      setStatus(t('codeEditor.selectAgentFirst'))
      openAgentAssistant()
      return
    }

    const selection = editor.getSelection()
    const selected = selection && !selection.isEmpty() ? model.getValueInRange(selection) : ''
    const source = (includeWholeFile ? model.getValue() : selected || model.getValue()).slice(0, 20_000)
    const fence = language?.language || 'text'
    const content = `${prompt}\n\nFile: ${filePath}\n\n\`\`\`${fence}\n${source}\n\`\`\``
    state.appendDraft(state.activeAgentId, content)
    openAgentAssistant()
    setStatus(t('codeEditor.addedToChat'))
  }, [filePath, language?.language, t])

  const runCode = useCallback(async () => {
    if (isRunning || useDebugStore.getState().status !== 'idle') return
    const reqSeq = ++runRequestSeqRef.current
    const isStaleRun = () => (
      unmountedRef.current
      || runRequestSeqRef.current !== reqSeq
      || !isSamePath(filePathRef.current, filePath)
    )
    setIsRunning(true)
    try {
      await saveCurrent()
      if (isStaleRun()) {
        return
      }
      const result = await desktopApi.process.runCode(filePath)
      if (isStaleRun()) {
        return
      }
      const lines = [
        result.command ? `> ${result.command}` : '',
        result.stdout,
        result.stderr,
        result.errorCode === 'runtime-missing'
          ? t('codeEditor.runtimeMissing')
          : result.errorCode === 'unsupported'
            ? t('codeEditor.unsupportedRunner')
            : result.errorCode === 'timeout'
              ? t('codeEditor.timedOut')
              : t('codeEditor.runFinished', {
                  code: result.exitCode ?? -1,
                  duration: result.durationMs,
                }),
      ].filter(Boolean).join('\n')
      usePanelStore.getState().showRunResult({
        text: lines,
        command: result.command,
        exitCode: result.exitCode,
        success: result.success,
        errorCode: result.errorCode,
      })
      if (result.errorCode === 'runtime-missing') setStatus(t('codeEditor.runtimeMissing'))
      else if (result.errorCode === 'unsupported') setStatus(t('codeEditor.unsupportedRunner'))
      else if (result.errorCode === 'timeout') setStatus(t('codeEditor.timedOut'))
      else setStatus(t('codeEditor.runFinished', {
        code: result.exitCode ?? -1,
        duration: result.durationMs,
      }))
    } catch (error) {
      if (isStaleRun()) {
        return
      }
      const text = errorMessage(error)
      // wps_10 D2: the raw backend message (paths, executable names, stderr
      // fragments) goes only into the output panel, which is the diagnostic
      // detail surface. The status bar shows a localized generic failure.
      usePanelStore.getState().showRunResult({
        text,
        command: '',
        exitCode: null,
        success: false,
        errorCode: 'failed',
      })
      setStatus(t('codeEditor.runFailed'))
    } finally {
      if (!isStaleRun()) {
        setIsRunning(false)
      }
    }
  }, [filePath, isRunning, saveCurrent, t])

  const startDebug = useCallback(async () => {
    if (useDebugStore.getState().status !== 'idle') return
    if (!debuggable) {
      setStatus(t('codeEditor.debugUnsupported'))
      return
    }
    const sessionId = crypto.randomUUID()
    if (!useDebugStore.getState().beginSession(sessionId, filePath)) return
    usePanelStore.getState().openTab('debug-console')
    setStatus(t('codeEditor.debugStarting'))
    try {
      await saveCurrent()
      if (useDebugStore.getState().sessionId !== sessionId) {
        useDebugStore.getState().finishStarting(sessionId, { ok: false })
        return
      }
      const breakpoints = (useDebugStore.getState().breakpoints[filePath] ?? []).map((line) => ({ file: filePath, line }))
      const result = await desktopApi.process.debugStart(
        sessionId,
        filePath,
        breakpoints,
        (event) => {
          if (useDebugStore.getState().sessionId !== sessionId) return
          handleDebugEvent(sessionId, event)
          if (event.event === 'exit') setStatus(t('codeEditor.debugSessionEnded'))
        },
      )
      if (!useDebugStore.getState().finishStarting(sessionId, result)) {
        // A Stop during native startup may arrive before the process has
        // been registered. Retry by its exact id once the start settles.
        if (result.ok) {
          await desktopApi.process.debugStop(sessionId).catch((error) => {
            console.warn('[CodeEditor] Could not clean up a superseded debug session', error)
          })
        }
        return
      }
      if (result.ok) {
        if (useDebugStore.getState().status === 'running') setStatus(t('codeEditor.debugRunning'))
      } else {
        setStatus(t(result.error === 'unsupported' ? 'codeEditor.debugUnsupported' : 'codeEditor.debugStartFailed'))
      }
    } catch (error) {
      console.error('[CodeEditor] debugStart failed', error)
      if (useDebugStore.getState().finishStarting(sessionId, { ok: false })) {
        setStatus(t('codeEditor.debugStartFailed'))
      }
    }
  }, [debuggable, filePath, saveCurrent, t])

  const stopDebug = useCallback(async () => {
    const sessionId = useDebugStore.getState().sessionId
    useDebugStore.getState().endSession()
    setStatus(t('codeEditor.debugSessionEnded'))
    if (sessionId) {
      try {
        await desktopApi.process.debugStop(sessionId)
      } catch (error) {
        console.warn('[CodeEditor] Could not stop debug session', error)
      }
    }
  }, [t])

  const restartDebug = useCallback(async () => {
    await stopDebug()
    if (unmountedRef.current || !isSamePath(filePathRef.current, filePath)) return
    await startDebug()
  }, [filePath, startDebug, stopDebug])

  const debugCommand = useCallback((command: DebugCommand) => {
    const sessionId = useDebugStore.getState().sessionId
    if (sessionId && useDebugStore.getState().status !== 'starting') {
      void desktopApi.process.debugCommand(sessionId, command).catch((error) => {
        console.warn('[CodeEditor] Debugger rejected a command', error)
      })
    }
  }, [])

  const toggleDebug = useCallback(() => {
    if (useDebugStore.getState().status === 'idle') {
      void startDebug()
    } else {
      debugCommand('continue')
    }
  }, [debugCommand, startDebug])

  const openChangeAll = useCallback(async () => {
    const editor = editorRef.current
    const symbol = getWordAtCursor()
    if (!editor || !symbol) {
      setStatus(t('codeEditor.symbolNotFound'))
      return
    }
    editor.setSelection(symbol.range)
    await runAction('editor.action.changeAll')
  }, [getWordAtCursor, runAction, t])

  const executeCommand = useCallback(async (command: CodeCommand) => {
    setContextMenu(null)
    const semantic = async (actionId: string, fallback = fileDefinition) => {
      if (!await runAction(actionId) && !fallback()) setStatus(t('codeEditor.semanticUnavailable'))
    }

    switch (command) {
      case 'run': await runCode(); break
      case 'definition': await semantic('editor.action.revealDefinition'); break
      case 'declaration': await semantic('editor.action.revealDeclaration'); break
      case 'type-definition': await semantic('editor.action.goToTypeDefinition'); break
      case 'implementation': await semantic('editor.action.goToImplementation'); break
      case 'references':
        if (!await runAction('editor.action.goToReferences')) collectReferences()
        break
      case 'peek': await semantic('editor.action.peekDefinition'); break
      case 'all-references': collectReferences(); break
      case 'all-implementations':
        if (!await runAction('editor.action.goToImplementation')) collectReferences()
        break
      case 'call-hierarchy':
        if (!await runAction('editor.showCallHierarchy')) setStatus(t('codeEditor.semanticUnavailable'))
        break
      case 'type-hierarchy':
        if (!await runAction('editor.showTypeHierarchy')) setStatus(t('codeEditor.semanticUnavailable'))
        break
      case 'add-chat': sendCodeToChat(t('codeEditor.addFileToChat'), true); break
      case 'inline-chat': setInlineChatOpen(true); break
      case 'explain': sendCodeToChat(t('codeEditor.explainPrompt')); break
      case 'review': sendCodeToChat(t('codeEditor.reviewPrompt')); break
      case 'rename':
        if (!await runAction('editor.action.rename')) await openChangeAll()
        break
      case 'change-all': await openChangeAll(); break
      case 'refactor':
        if (!await runAction('editor.action.refactor')) setStatus(t('codeEditor.semanticUnavailable'))
        break
      case 'source-action':
        if (!await runAction('editor.action.sourceAction')) setStatus(t('codeEditor.semanticUnavailable'))
        break
      case 'cut': await runAction('editor.action.clipboardCutAction'); break
      case 'copy': await runAction('editor.action.clipboardCopyAction'); break
      case 'paste': await runAction('editor.action.clipboardPasteAction'); break
    }
  }, [collectReferences, fileDefinition, openChangeAll, runAction, runCode, sendCodeToChat, t])

  const executeCommandRef = useRef(executeCommand)
  executeCommandRef.current = executeCommand
  const saveCurrentRef = useRef(saveCurrent)
  saveCurrentRef.current = saveCurrent
  const printCurrentRef = useRef<(() => void) | undefined>(undefined)
  const toggleDebugRef = useRef(toggleDebug)
  toggleDebugRef.current = toggleDebug
  const stopDebugRef = useRef(stopDebug)
  stopDebugRef.current = stopDebug
  const restartDebugRef = useRef(restartDebug)
  restartDebugRef.current = restartDebug
  const debugCommandRef = useRef(debugCommand)
  debugCommandRef.current = debugCommand

  useEffect(() => {
    if (loadState !== 'ready') {
      printCurrentRef.current = undefined
      onRegisterPrint?.(null)
      return
    }
    const controller = createCodePrintController({
      getContent: () => {
        const model = modelRef.current
        if (!model || model.isDisposed()) return null
        return model.getValue()
      },
      getTitle: () => baseName(filePathRef.current) || filePathRef.current,
    })
    printCurrentRef.current = controller.triggerPrint
    onRegisterPrint?.(controller.triggerPrint)
    return () => {
      printCurrentRef.current = undefined
      onRegisterPrint?.(null)
      controller.dispose()
    }
  }, [filePath, loadState, onRegisterPrint])

  useEffect(() => {
    let cursorTimer: number | undefined
    setAgentCursor(null)
    const unsubscribe = documentBridge.subscribeDocumentEvents((event: DocumentEvent) => {
      if (event.engine !== 'monaco' || event.type !== 'cursor-moved' || !event.position?.line || !event.position.column) return
      const editor = editorRef.current
      if (!editor) return
      const visible = editor.getScrolledVisiblePosition({
        lineNumber: event.position.line,
        column: event.position.column,
      })
      if (!visible) return
      setAgentCursor({ x: visible.left, y: visible.top, label: event.agentName || 'Agent' })
      window.clearTimeout(cursorTimer)
      cursorTimer = window.setTimeout(() => setAgentCursor(null), 1800)
    })
    return () => {
      unsubscribe()
      window.clearTimeout(cursorTimer)
    }
  }, [filePath])

  useMonacoDocument({
    editorHostRef, language, unmountedRef, filePath, modelRef, setLoadState, nonUtf8Ref,
    baselineStatRef, suppressDirtyRef, savedAlternativeVersionIdRef, editorRef,
    decorationsRef, onDirtyRef, onDirtyChangeRef, setCursor, setContextMenu, debuggable, saveCurrentRef, printCurrentRef,
    onShellNextTabRef, onShellPreviousTabRef, onShellCloseTabRef, executeCommandRef, toggleDebugRef,
    stopDebugRef, restartDebugRef, debugCommandRef, onReadyRef, fontSize, changeFontSize
  })

  useCodeBreakpointDecorations({
    editorRef, loadState, debugBreakpoints, debugCurrentFile, filePath, debugCurrentLine, decorationsRef
  })

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return
      if ((!event.ctrlKey && !event.metaKey) || event.altKey) return
      const target = event.target
      if (!(target instanceof Element) || !target.closest('[data-code-editor-root]')) return
      const keyLower = event.key.toLowerCase()
      if (event.shiftKey && (keyLower === 's' || event.code === 'KeyS')) {
        event.preventDefault()
        event.stopPropagation()
        void saveAsCurrent().catch((error: unknown) => {
          if (error instanceof Error && error.message === t('errors.cancelled')) return
          console.error('[CodeEditor] Save As failed:', error)
        })
        return
      }
      if (!event.shiftKey && (keyLower === 'o' || event.code === 'KeyO')) {
        event.preventDefault()
        event.stopPropagation()
        invokeOfficeAction('open', { source: 'keyboard' })
        return
      }
      if (event.shiftKey && (keyLower === 'n' || event.code === 'KeyN')) {
        event.preventDefault()
        event.stopPropagation()
        invokeOfficeAction('newWindow', { source: 'keyboard' })
        return
      }
      // Inside Monaco, Ctrl/Cmd+P is handled by the `office-agentic.code.print` action.
      if (!event.shiftKey && (keyLower === 'p' || event.code === 'KeyP') && !target.closest('.monaco-editor')) {
        event.preventDefault()
        event.stopPropagation()
        invokeOfficeAction('print', { source: 'keyboard' })
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [saveAsCurrent, t])

  useEffect(() => {
    const applyTheme = () => monaco.editor.setTheme(getDarkTheme() ? 'officeagentic-code-dark' : 'officeagentic-code-light')
    const observer = new MutationObserver(applyTheme)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    applyTheme()
    return () => observer.disconnect()
  }, [])

  const scheduleEditorFocus = useCallback(() => {
    requestAnimationFrame(() => {
      if (hasOpenModalDialog()) return
      const domNode = editorRef.current?.getDomNode?.()
      if (domNode && !domNode.isConnected) return
      editorRef.current?.focus()
    })
  }, [])

  useEffect(() => {
    if (!contextMenu) return
    const close = (event: MouseEvent) => {
      const menu = (event.target as Element).closest?.('[data-code-context-menu]')
      if (menu) return
      setContextMenu(null)
    }
    const closeOnKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) return
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setContextMenu(null)
      scheduleEditorFocus()
    }
    const closeOnScroll = (event: Event) => {
      const target = event.target
      if (target instanceof Element && target.closest('[data-code-context-menu]')) return
      setContextMenu(null)
    }
    const closeImmediately = () => setContextMenu(null)
    const scrollDisposable = editorRef.current?.onDidScrollChange((event) => {
      if (event.scrollTopChanged || event.scrollLeftChanged) setContextMenu(null)
    })
    window.addEventListener('mousedown', close, true)
    window.addEventListener('keydown', closeOnKeyDown, true)
    window.addEventListener('scroll', closeOnScroll, true)
    window.addEventListener('resize', closeImmediately)
    window.addEventListener('blur', closeImmediately)
    return () => {
      window.removeEventListener('mousedown', close, true)
      window.removeEventListener('keydown', closeOnKeyDown, true)
      window.removeEventListener('scroll', closeOnScroll, true)
      window.removeEventListener('resize', closeImmediately)
      window.removeEventListener('blur', closeImmediately)
      scrollDisposable?.dispose()
    }
  }, [contextMenu, scheduleEditorFocus])

  const submitInlineChat = () => {
    const instruction = inlineInstruction.trim()
    if (!instruction) return
    sendCodeToChat(t('codeEditor.inlinePrompt', { instruction }))
    setInlineInstruction('')
    setInlineChatOpen(false)
  }

  const menuStyle: CSSProperties | undefined = contextMenu
    ? (() => {
        const maxHeight = Math.max(160, window.innerHeight - 8)
        const expectedHeight = Math.min(672, maxHeight)
        return {
          left: Math.max(4, Math.min(contextMenu.x, window.innerWidth - 290)),
          top: Math.max(4, Math.min(contextMenu.y, window.innerHeight - expectedHeight - 4)),
          maxHeight,
        }
      })()
    : undefined

  const menuGroups: Array<Array<{ command: CodeCommand; label: string; shortcut?: string; arrow?: boolean }>> = [
    [{ command: 'run', label: t('codeEditor.runCode'), shortcut: 'Ctrl+Alt+N' }],
    [
      { command: 'definition', label: t('codeEditor.goToDefinition'), shortcut: 'F12' },
      { command: 'declaration', label: t('codeEditor.goToDeclaration') },
      { command: 'type-definition', label: t('codeEditor.goToTypeDefinition') },
      { command: 'implementation', label: t('codeEditor.goToImplementation'), shortcut: 'Ctrl+F12' },
      { command: 'references', label: t('codeEditor.goToReferences'), shortcut: 'Shift+F12' },
      { command: 'peek', label: t('codeEditor.peek') },
      { command: 'all-references', label: t('codeEditor.findAllReferences'), shortcut: 'Shift+Alt+F12' },
      { command: 'all-implementations', label: t('codeEditor.findAllImplementations') },
      { command: 'call-hierarchy', label: t('codeEditor.showCallHierarchy'), shortcut: 'Shift+Alt+H' },
      { command: 'type-hierarchy', label: t('codeEditor.showTypeHierarchy') },
    ],
    [
      { command: 'add-chat', label: t('codeEditor.addFileToChat') },
      { command: 'inline-chat', label: t('codeEditor.inlineChat'), shortcut: 'Ctrl+I' },
      { command: 'explain', label: t('codeEditor.explain') },
      { command: 'review', label: t('codeEditor.review') },
    ],
    [
      { command: 'rename', label: t('codeEditor.renameSymbol'), shortcut: 'F2' },
      { command: 'change-all', label: t('codeEditor.changeAllOccurrences'), shortcut: 'Ctrl+F2' },
      { command: 'refactor', label: t('codeEditor.refactor'), shortcut: 'Ctrl+Shift+R' },
      { command: 'source-action', label: t('codeEditor.sourceAction') },
    ],
    [
      { command: 'cut', label: t('codeEditor.cut'), shortcut: 'Ctrl+X' },
      { command: 'copy', label: t('codeEditor.copy'), shortcut: 'Ctrl+C' },
      { command: 'paste', label: t('codeEditor.paste'), shortcut: 'Ctrl+V' },
    ],
  ]

  const editorZoom = fontSize / CODE_FONT_SIZE_DEFAULT
  const zoomPercent = Math.round(editorZoom * 100)

  const debugTooltipClass = 'h-7 w-7'

  return (
    <TooltipProvider delayDuration={450}>
      <div ref={rootRef} className="relative flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-background" data-manages-document-zoom data-code-editor-root data-testid="code-editor-root">
        <div className="flex h-9 shrink-0 items-center gap-1 border-b bg-card px-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 gap-1.5 px-2 text-xs"
            onClick={() => void runCode()}
            disabled={isRunning || !language?.runnable || debugging}
            data-testid="code-run-button"
          >
            <Play className="h-3.5 w-3.5" />
            {isRunning ? <WaitingText text={t('codeEditor.running')} /> : t('codeEditor.runCode')}
          </Button>
          <span className="h-4 w-px bg-border" aria-hidden="true" />
          {debugging ? (
            <>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className={debugTooltipClass}
                    onClick={() => debugCommand('continue')}
                    disabled={!paused}
                    aria-label={t('codeEditor.continueDebug')}
                    data-testid="code-debug-continue"
                  >
                    <Play className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('codeEditor.continueDebug')} (F5)</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className={debugTooltipClass}
                    onClick={() => debugCommand('step-over')}
                    disabled={!paused}
                    aria-label={t('codeEditor.stepOver')}
                  >
                    <StepForward className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('codeEditor.stepOver')} (F10)</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className={debugTooltipClass}
                    onClick={() => debugCommand('step-into')}
                    disabled={!paused}
                    aria-label={t('codeEditor.stepInto')}
                  >
                    <CornerDownRight className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('codeEditor.stepInto')} (F11)</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className={debugTooltipClass}
                    onClick={() => debugCommand('step-out')}
                    disabled={!paused}
                    aria-label={t('codeEditor.stepOut')}
                  >
                    <CornerUpLeft className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('codeEditor.stepOut')} (Shift+F11)</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className={debugTooltipClass}
                    onClick={() => {
                      void restartDebug()
                    }}
                    aria-label={t('codeEditor.restartDebug')}
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('codeEditor.restartDebug')} (Ctrl+Shift+F5)</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className={debugTooltipClass}
                    onClick={() => { void stopDebug() }}
                    aria-label={t('codeEditor.stopDebug')}
                    data-testid="code-debug-stop"
                  >
                    <Square className="h-3 w-3 fill-current" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">{t('codeEditor.stopDebug')} (Shift+F5)</TooltipContent>
              </Tooltip>
            </>
          ) : (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-7 gap-1.5 px-2 text-xs"
                  onClick={() => void startDebug()}
                  disabled={!debuggable || isRunning}
                  data-testid="code-debug-button"
                >
                  <Bug className="h-3.5 w-3.5" />
                  {t('codeEditor.startDebug')}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom">{t('codeEditor.startDebug')} (F5)</TooltipContent>
            </Tooltip>
          )}
          <span className="h-4 w-px bg-border" aria-hidden="true" />
          <FileCode2 className="ml-1 h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
          <span className="truncate text-xs font-medium">{language?.label ?? t('codeEditor.title')}</span>
          <span className="ml-auto truncate text-[11px] text-muted-foreground">{filePath}</span>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-7 w-7 shrink-0"
                onClick={() => usePanelStore.getState().openTab('output')}
                aria-label={t('codeEditor.output')}
              >
                <Terminal className="h-3.5 w-3.5" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom">{t('codeEditor.output')}</TooltipContent>
          </Tooltip>
        </div>

        <div className="relative min-h-0 flex-1">
          <div
            ref={editorHostRef}
            className="absolute inset-0"
            data-testid="monaco-editor-host"
            data-code-zoom={editorZoom}
          />
          {agentCursor && (
            <div
              className="pointer-events-none absolute z-20"
              style={{ left: agentCursor.x, top: agentCursor.y }}
              data-testid="agent-live-cursor"
            >
              <MousePointer2 className="absolute -left-1 -top-1 h-4 w-4 fill-fuchsia-500 text-fuchsia-700 drop-shadow" />
              <span className="absolute left-1 top-0 whitespace-nowrap rounded bg-fuchsia-600 px-1.5 py-0.5 text-[10px] font-medium text-white shadow">
                {agentCursor.label}
              </span>
            </div>
          )}
          {loadState === 'loading' && (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-background text-sm text-muted-foreground">
              <WaitingText text={t('codeEditor.loading')} />
            </div>
          )}
          {loadState === 'error' && (
            <LiveFeedback
              variant="error"
              className="absolute inset-0 z-10 flex items-center justify-center bg-background text-sm text-destructive"
            >
              {t('codeEditor.cannotLoad')}
            </LiveFeedback>
          )}

          {inlineChatOpen && (
            <div className="absolute left-6 right-6 top-3 z-30 border border-primary/40 bg-card p-2 shadow-xl" data-testid="code-inline-chat">
              <div className="flex items-start gap-2">
                <MessageSquareCode className="mt-2 h-4 w-4 shrink-0 text-primary" />
                <textarea
                  autoFocus
                  rows={2}
                  className="min-h-14 flex-1 resize-none border-0 bg-transparent px-1 py-1.5 text-sm outline-none"
                  placeholder={t('codeEditor.inlinePlaceholder')}
                  aria-label={t('codeEditor.inlinePlaceholder')}
                  value={inlineInstruction}
                  onChange={(event) => setInlineInstruction(event.target.value)}
                  onKeyDown={(event) => {
                    if (isImeComposing(event)) return
                    if (event.key === 'Enter' && !event.shiftKey) {
                      event.preventDefault()
                      submitInlineChat()
                    }
                    if (event.key === 'Escape') {
                      event.preventDefault()
                      event.stopPropagation()
                      setInlineChatOpen(false)
                      scheduleEditorFocus()
                    }
                  }}
                />
                <Button type="button" size="sm" className="h-8 gap-1" onClick={submitInlineChat} disabled={!inlineInstruction.trim()}>
                  <Send className="h-3.5 w-3.5" />
                  {t('codeEditor.sendToChat')}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="h-8 w-8"
                  onClick={() => {
                    setInlineChatOpen(false)
                    scheduleEditorFocus()
                  }}
                  aria-label={t('codeEditor.cancel')}
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            </div>
          )}
        </div>
        {hintVisible && (
          <div
            className="pointer-events-none absolute bottom-9 left-1/2 z-30 -translate-x-1/2 rounded-md bg-foreground/85 px-3 py-1.5 text-xs font-medium text-background shadow-lg"
            role="status"
            aria-live="polite"
          >
            {t('appShell.documentZoom', { percent: zoomPercent })}
          </div>
        )}

        <div className="flex h-6 shrink-0 items-center border-t bg-card px-3 text-[11px] text-muted-foreground select-none">
          <div className="flex items-center gap-4 min-w-0">
            <span>{t('codeEditor.lineColumn', cursor)}</span>
            <span>{t('codeEditor.spaces', { count: 2 })}</span>
            <span>UTF-8</span>
            <span>{language?.label}</span>
            {debugging && (
              <span className={paused ? 'text-amber-600 dark:text-amber-400' : 'text-green-600 dark:text-green-400'}>
                {paused
                  ? `${t('codeEditor.debugPaused')}${debugCurrentLine ? ` ${debugCurrentLine}` : ''}`
                  : t('codeEditor.debugRunning')}
              </span>
            )}
          </div>
          {status && <span className="ml-auto mr-3 max-w-[40%] truncate text-foreground">{status}</span>}
          <div className={cn('flex items-center shrink-0', !status && 'ml-auto')}>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  onClick={resetFontSize}
                  aria-label={t('appShell.documentZoom', { percent: zoomPercent })}
                  data-testid="code-editor-zoom-status"
                >
                  <span>{zoomPercent}%</span>
                </button>
              </TooltipTrigger>
              <TooltipContent side="top">
                {t('appShell.documentZoom', { percent: zoomPercent })} (Ctrl+0)
              </TooltipContent>
            </Tooltip>
          </div>
        </div>

        {contextMenu && createPortal(
          <div
            className="fixed z-[2147483200] w-[286px] overflow-y-auto rounded-[4px] border border-black/15 bg-card py-1 text-[13px] text-card-foreground shadow-2xl dark:border-white/15"
            style={menuStyle}
            data-code-context-menu
            role="menu"
            onMouseDown={(event) => event.stopPropagation()}
          >
            {menuGroups.map((group, groupIndex) => (
              <div key={groupIndex} className={groupIndex > 0 ? 'border-t border-border py-1' : 'pb-1'}>
                {group.map((item) => (
                  <button
                    type="button"
                    role="menuitem"
                    key={item.command}
                    className="flex h-7 w-full items-center px-3 text-left outline-none hover:bg-accent focus:bg-accent disabled:opacity-45"
                    onClick={() => void executeCommand(item.command)}
                    disabled={item.command === 'run' && (!language?.runnable || isRunning || debugging)}
                  >
                    <span className="min-w-0 flex-1 truncate">{item.label}</span>
                    {item.shortcut && <span className="ml-4 shrink-0 text-[11px] text-muted-foreground">{item.shortcut}</span>}
                    {item.arrow && <ChevronRight className="ml-2 h-3.5 w-3.5 shrink-0 text-muted-foreground" />}
                  </button>
                ))}
              </div>
            ))}
          </div>,
          document.body,
        )}
      </div>
    </TooltipProvider>
  )
}
