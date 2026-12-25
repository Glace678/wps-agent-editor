import { useEffect } from 'react'
import * as monaco from 'monaco-editor'
import { CodeLanguageDefinition } from '@/lib/code-languages'
import { pathKey } from '@/lib/path'
import { useDebugStore } from '@/stores/debug.store'
import type { DebugCommand } from '@/types/code'
import { documentBridge } from '../agent/document-bridge'
import { readFileBytes } from '../utils/file-io'
import { CODE_FONT_LINE_HEIGHT_RATIO, CODE_FONT_SIZE_DEFAULT, decodeSource, getDarkTheme } from '../utils/code-editor-constants'
import { installFixedVerticalScrollbar } from '../utils/code-fixed-scrollbar'
import { configureMonaco } from '../utils/code-monaco-setup'
import type { CodeCommand } from './CodeEditor'

const MAX_VIEW_STATES = 64
const viewStates = new Map<string, monaco.editor.ICodeEditorViewState>()

function rememberViewState(filePath: string, state: monaco.editor.ICodeEditorViewState): void {
  const key = pathKey(filePath)
  viewStates.delete(key)
  viewStates.set(key, state)
  while (viewStates.size > MAX_VIEW_STATES) {
    const oldest = viewStates.keys().next().value
    if (oldest === undefined) break
    viewStates.delete(oldest)
  }
}

interface MonacoDocumentOptions {
  editorHostRef: React.RefObject<HTMLDivElement>
  language: CodeLanguageDefinition|null
  unmountedRef: React.MutableRefObject<boolean>
  filePath: string
  modelRef: React.MutableRefObject<monaco.editor.ITextModel | null>
  setLoadState: React.Dispatch<React.SetStateAction<"loading" | "error" | "ready">>
  nonUtf8Ref: React.MutableRefObject<boolean>
  editorRef: React.MutableRefObject<monaco.editor.IStandaloneCodeEditor | null>
  decorationsRef: React.MutableRefObject<monaco.editor.IEditorDecorationsCollection | null>
  onDirtyRef: React.MutableRefObject<() => void>
  setCursor: React.Dispatch<React.SetStateAction<{ line: number; column: number; }>>
  setContextMenu: React.Dispatch<React.SetStateAction<{ x: number; y: number; } | null>>
  debuggable: boolean
  saveCurrentRef: React.MutableRefObject<() => Promise<void>>
  onShellNextTabRef: React.MutableRefObject<(() => void) | undefined>
  onShellPreviousTabRef: React.MutableRefObject<(() => void) | undefined>
  onShellCloseTabRef: React.MutableRefObject<(() => void) | undefined>
  executeCommandRef: React.MutableRefObject<(command: CodeCommand) => Promise<void>>
  toggleDebugRef: React.MutableRefObject<() => void>
  stopDebugRef: React.MutableRefObject<() => Promise<void>>
  restartDebugRef: React.MutableRefObject<() => Promise<void>>
  debugCommandRef: React.MutableRefObject<(command: DebugCommand) => void>
  onReadyRef: React.MutableRefObject<() => void>
  changeFontSize: (delta: number) => void
}

export function useMonacoDocument({
    editorHostRef, language, unmountedRef, filePath, modelRef, setLoadState, nonUtf8Ref, editorRef,
    decorationsRef, onDirtyRef, setCursor, setContextMenu, debuggable, saveCurrentRef,
    onShellNextTabRef, onShellPreviousTabRef, onShellCloseTabRef, executeCommandRef, toggleDebugRef,
    stopDebugRef, restartDebugRef, debugCommandRef, onReadyRef, changeFontSize
}: MonacoDocumentOptions) {
  useEffect(() => {
    configureMonaco()
    const host = editorHostRef.current
    if (!host || !language) return
    let cancelled = false
    let editor: monaco.editor.IStandaloneCodeEditor | null = null
    // Whether this mount created the monaco model (so we own its lifecycle).
    let createdModel = false
    unmountedRef.current = false
    const disposables: monaco.IDisposable[] = []
    const uri = monaco.Uri.file(filePath)
    const unsubscribePlainText = documentBridge.subscribePlainText((value) => {
      const model = modelRef.current
      if (!model || model.getValue() === value) return
      model.pushEditOperations(
        [],
        [{ range: model.getFullModelRange(), text: value }],
        () => null,
      )
    })

    const mount = async () => {
      setLoadState('loading')
      try {
        let model = monaco.editor.getModel(uri)
        if (!model) {
          const bytes = await readFileBytes(filePath)
          if (cancelled) return
          // Detect non-UTF-8 content so we can fail closed on save instead of
          // silently corrupting the file by re-encoding it as UTF-8.
          try {
            const body = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
              ? bytes.subarray(3)
              : bytes
            new TextDecoder('utf-8', { fatal: true }).decode(body)
            nonUtf8Ref.current = false
          } catch {
            nonUtf8Ref.current = true
          }
          model = monaco.editor.createModel(decodeSource(bytes), language.language, uri)
          createdModel = true
        } else {
          monaco.editor.setModelLanguage(model, language.language)
          nonUtf8Ref.current = false
        }
        if (cancelled) return

        modelRef.current = model
        documentBridge.setPlainText(model.getValue(), filePath, 'system')
        editor = monaco.editor.create(host, {
          model,
          theme: getDarkTheme() ? 'officeagentic-code-dark' : 'officeagentic-code-light',
          automaticLayout: true,
          contextmenu: false,
          fontFamily: 'Cascadia Code, Consolas, monospace',
          fontSize: CODE_FONT_SIZE_DEFAULT,
          lineHeight: Math.round(CODE_FONT_SIZE_DEFAULT * CODE_FONT_LINE_HEIGHT_RATIO),
          fontLigatures: true,
          minimap: { enabled: true, maxColumn: 100, renderCharacters: false },
          bracketPairColorization: { enabled: true, independentColorPoolPerBracketType: true },
          guides: { bracketPairs: true, indentation: true },
          folding: true,
          glyphMargin: true,
          stickyScroll: { enabled: true },
          smoothScrolling: true,
          cursorSmoothCaretAnimation: 'on',
          cursorBlinking: 'smooth',
          scrollBeyondLastLine: false,
          renderWhitespace: 'selection',
          renderControlCharacters: true,
          formatOnPaste: true,
          formatOnType: true,
          linkedEditing: true,
          padding: { top: 8, bottom: 8 },
          wordWrap: 'off',
        })
        editorRef.current = editor
        documentBridge.setCodeEditor({
          getValue: () => model.getValue(),
          getPosition: () => editor?.getPosition() ?? null,
          getLineCount: () => model.getLineCount(),
          getLineMaxColumn: (lineNumber) => model.getLineMaxColumn(lineNumber),
          executeEdits: (source, edits) => {
            editor?.executeEdits(source, edits)
          },
          setPosition: (position) => editor?.setPosition(position),
          revealPositionInCenter: (position) => editor?.revealPositionInCenter(position),
        }, filePath)
        decorationsRef.current = editor.createDecorationsCollection([])
        disposables.push(installFixedVerticalScrollbar(editor, host))
        const savedViewState = viewStates.get(pathKey(filePath))
        if (savedViewState) editor.restoreViewState(savedViewState)

        disposables.push(
          editor.onDidChangeModelContent(() => {
            documentBridge.setPlainText(model.getValue(), filePath)
            onDirtyRef.current()
          }),
          editor.onDidChangeCursorPosition((event) => {
            setCursor({ line: event.position.lineNumber, column: event.position.column })
          }),
          editor.onContextMenu((event) => {
            const browserEvent = event.event.browserEvent
            browserEvent.preventDefault()
            setContextMenu({ x: browserEvent.clientX, y: browserEvent.clientY })
          }),
          editor.onMouseDown((event) => {
            const target = event.target
            const gutterClick = target.type === monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN
              || target.type === monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS
            if (!gutterClick || !debuggable) return
            const line = target.position?.lineNumber
            if (line) useDebugStore.getState().toggleBreakpoint(filePath, line)
          }),
        )

        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
          void saveCurrentRef.current().catch((error: unknown) => {
            console.error('[CodeEditor] Save failed:', error)
          })
        })
        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Tab, () => onShellNextTabRef.current?.())
        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.Tab, () => onShellPreviousTabRef.current?.())
        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyW, () => onShellCloseTabRef.current?.())
        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.KeyN, () => { void executeCommandRef.current('run') })
        editor.addCommand(monaco.KeyCode.F12, () => { void executeCommandRef.current('definition') })
        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.F12, () => { void executeCommandRef.current('implementation') })
        editor.addCommand(monaco.KeyMod.Shift | monaco.KeyCode.F12, () => { void executeCommandRef.current('references') })
        editor.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.F12, () => { void executeCommandRef.current('all-references') })
        editor.addCommand(monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyH, () => { void executeCommandRef.current('call-hierarchy') })
        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyI, () => { void executeCommandRef.current('inline-chat') })
        editor.addCommand(monaco.KeyCode.F2, () => { void executeCommandRef.current('rename') })
        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.F2, () => { void executeCommandRef.current('change-all') })
        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyR, () => { void executeCommandRef.current('refactor') })
        editor.addCommand(monaco.KeyCode.F5, () => { toggleDebugRef.current() })
        editor.addCommand(monaco.KeyMod.Shift | monaco.KeyCode.F5, () => { void stopDebugRef.current() })
        editor.addCommand(monaco.KeyCode.F10, () => { debugCommandRef.current('step-over') })
        editor.addCommand(monaco.KeyCode.F11, () => { debugCommandRef.current('step-into') })
        editor.addCommand(monaco.KeyMod.Shift | monaco.KeyCode.F11, () => { debugCommandRef.current('step-out') })
        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.F5, () => {
          void restartDebugRef.current()
        })

        setLoadState('ready')
        onReadyRef.current()
        requestAnimationFrame(() => editor?.focus())
      } catch (error) {
        console.error('[CodeEditor] source file load failed:', error)
        if (!cancelled) setLoadState('error')
      }
    }

    void mount()

    let wheelAccumulator = 0
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return
      event.preventDefault()
      event.stopPropagation()
      wheelAccumulator += event.deltaY
      const steps = Math.trunc(wheelAccumulator / 100)
      if (steps === 0) return
      wheelAccumulator -= steps * 100
      changeFontSize(-steps)
    }
    host.addEventListener('wheel', onWheel, { passive: false, capture: true })

    return () => {
      cancelled = true
      unmountedRef.current = true
      unsubscribePlainText()
      documentBridge.clear()
      host.removeEventListener('wheel', onWheel, { capture: true })
      if (editor) {
        const viewState = editor.saveViewState()
        if (viewState) rememberViewState(filePath, viewState)
      }
      disposables.forEach((disposable) => disposable.dispose())
      editor?.dispose()
      if (editorRef.current === editor) editorRef.current = null
      if (modelRef.current?.uri.toString() === uri.toString()) {
        // Dispose only models this mount created; reused/cached models stay alive.
        if (createdModel && !modelRef.current.isDisposed()) modelRef.current.dispose()
        modelRef.current = null
      }
      decorationsRef.current = null
    }
  }, [filePath, language])
}
