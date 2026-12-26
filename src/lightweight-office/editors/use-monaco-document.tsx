import { useEffect } from 'react'
import * as monaco from 'monaco-editor'
import { desktopApi } from '@/platform'
import { CodeLanguageDefinition } from '@/lib/code-languages'
import { pathKey } from '@/lib/path'
import {
  MONACO_MODEL_CACHE_BUDGETS,
  resolveCacheBudget,
} from '@/lib/memory-tier'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import { useDebugStore } from '@/stores/debug.store'
import type { DebugCommand } from '@/types/code'
import { documentBridge } from '../agent/document-bridge'
import { onPreparedFileCacheInvalidate, readFileBytes } from '../utils/file-io'
import { CODE_FONT_LINE_HEIGHT_RATIO, CODE_FONT_SIZE_DEFAULT, decodeSource, getDarkTheme } from '../utils/code-editor-constants'
import { installFixedVerticalScrollbar } from '../utils/code-fixed-scrollbar'
import { notifyCodeEditorMounted, notifyCodeEditorUnmounted, registerMonacoIdleTeardownHook } from '../utils/code-monaco-environment'
import { configureMonaco } from '../utils/code-monaco-setup'
import type { CodeCommand } from './CodeEditor'

const MAX_VIEW_STATES = 64
const viewStates = new Map<string, monaco.editor.ICodeEditorViewState>()

interface CachedCodeModel {
  model: monaco.editor.ITextModel
  size: number
  modifiedAt: number
  bytes: number
  nonUtf8: boolean
  lastAccessedAt: number
}

export const MAX_CACHED_MODELS = MONACO_MODEL_CACHE_BUDGETS.high.maxEntries
export const MAX_CACHED_MODEL_BYTES = MONACO_MODEL_CACHE_BUDGETS.high.maxBytes
const cachedCodeModels = new Map<string, CachedCodeModel>()
let cachedCodeModelsBytes = 0
const activeModelRefs = new Map<string, number>()

function currentCodeModelCacheBudget() {
  return resolveCacheBudget(MONACO_MODEL_CACHE_BUDGETS)
}

export function retainMonacoModelRef(uriKey: string): number {
  const next = (activeModelRefs.get(uriKey) ?? 0) + 1
  activeModelRefs.set(uriKey, next)
  return next
}

export function releaseMonacoModelRef(uriKey: string): number {
  const current = activeModelRefs.get(uriKey) ?? 0
  if (current <= 1) {
    activeModelRefs.delete(uriKey)
    return 0
  }
  const next = current - 1
  activeModelRefs.set(uriKey, next)
  return next
}

export function getActiveMonacoModelRefCount(uriKey: string): number {
  return activeModelRefs.get(uriKey) ?? 0
}

export function getCachedCodeModelCount(): number {
  return cachedCodeModels.size
}

export interface ManagedMonacoModelReleaseOptions {
  model: monaco.editor.ITextModel
  cacheKey: string
  dirty: boolean
  nonUtf8: boolean
  stat: { size: number; modifiedAt: number } | null
  bytes: number
}

export function releaseManagedMonacoModel({
  model,
  cacheKey,
  dirty,
  nonUtf8,
  stat,
  bytes,
}: ManagedMonacoModelReleaseOptions): 'retained' | 'cached' | 'disposed' | 'already-disposed' {
  const uriKey = model.uri.toString()
  const remaining = releaseMonacoModelRef(uriKey)
  if (remaining > 0) return 'retained'
  if (model.isDisposed()) return 'already-disposed'
  const budget = currentCodeModelCacheBudget()
  if (
    !dirty
    && !nonUtf8
    && stat
    && bytes > 0
    && bytes <= budget.maxBytes
  ) {
    storeCachedCodeModel(cacheKey, {
      model,
      size: stat.size,
      modifiedAt: stat.modifiedAt,
      bytes,
      nonUtf8: false,
      lastAccessedAt: Date.now(),
    })
    return 'cached'
  }
  model.dispose()
  return 'disposed'
}

async function tryStatCodeFile(
  filePath: string,
): Promise<{ size: number; modifiedAt: number } | null> {
  try {
    const stat = await desktopApi.files.stat(filePath)
    if (
      !stat?.exists
      || typeof stat.size !== 'number'
      || typeof stat.modifiedAt !== 'number'
    ) {
      return null
    }
    return { size: stat.size, modifiedAt: stat.modifiedAt }
  } catch {
    return null
  }
}

function removeCachedCodeModelEntry(key: string, disposeModel: boolean): void {
  const entry = cachedCodeModels.get(key)
  if (!entry) return
  cachedCodeModels.delete(key)
  cachedCodeModelsBytes = Math.max(0, cachedCodeModelsBytes - entry.bytes)
  if (
    disposeModel
    && !entry.model.isDisposed()
    && getActiveMonacoModelRefCount(entry.model.uri.toString()) === 0
  ) {
    entry.model.dispose()
  }
}

function storeCachedCodeModel(key: string, entry: CachedCodeModel): void {
  const budget = currentCodeModelCacheBudget()
  if (entry.bytes > budget.maxBytes || entry.model.isDisposed()) return
  const existing = cachedCodeModels.get(key)
  if (existing) {
    removeCachedCodeModelEntry(key, existing.model !== entry.model)
  }
  while (
    cachedCodeModels.size >= budget.maxEntries
    || cachedCodeModelsBytes + entry.bytes > budget.maxBytes
  ) {
    const oldestKey = cachedCodeModels.keys().next().value
    if (oldestKey === undefined) break
    removeCachedCodeModelEntry(oldestKey, true)
  }
  cachedCodeModels.set(key, entry)
  cachedCodeModelsBytes += entry.bytes
}

export function evictCachedCodeModel(filePath: string): void {
  removeCachedCodeModelEntry(pathKey(filePath), true)
}

export function evictIdleCachedCodeModels(maxAgeMs: number, now: number = Date.now()): number {
  let evicted = 0
  for (const [key, entry] of [...cachedCodeModels.entries()]) {
    if (now - entry.lastAccessedAt >= maxAgeMs) {
      removeCachedCodeModelEntry(key, true)
      evicted += 1
    }
  }
  return evicted
}

export function clearCachedCodeModels(): void {
  for (const key of [...cachedCodeModels.keys()]) {
    removeCachedCodeModelEntry(key, true)
  }
}

export function getCachedCodeModelsStats(): { entries: number; bytes: number } {
  return { entries: cachedCodeModels.size, bytes: cachedCodeModelsBytes }
}

registerMonacoIdleTeardownHook(clearCachedCodeModels)

registerCacheEvictionParticipant({
  id: 'monacoCodeModels',
  evictIdle: evictIdleCachedCodeModels,
  clear: clearCachedCodeModels,
})

onPreparedFileCacheInvalidate((filePath) => {
  if (filePath) {
    evictCachedCodeModel(filePath)
    return
  }
  clearCachedCodeModels()
})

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

export interface MonacoDocumentActionHandlers {
  saveCurrentRef: React.MutableRefObject<() => Promise<void>>
  onShellNextTabRef: React.MutableRefObject<(() => void) | undefined>
  onShellPreviousTabRef: React.MutableRefObject<(() => void) | undefined>
  onShellCloseTabRef: React.MutableRefObject<(() => void) | undefined>
  executeCommandRef: React.MutableRefObject<(command: CodeCommand) => Promise<void>>
  toggleDebugRef: React.MutableRefObject<() => void>
  stopDebugRef: React.MutableRefObject<() => Promise<void>>
  restartDebugRef: React.MutableRefObject<() => Promise<void>>
  debugCommandRef: React.MutableRefObject<(command: DebugCommand) => void>
}

export function registerMonacoDocumentActions(
  editor: Pick<monaco.editor.IStandaloneCodeEditor, 'addAction'>,
  {
    saveCurrentRef,
    onShellNextTabRef,
    onShellPreviousTabRef,
    onShellCloseTabRef,
    executeCommandRef,
    toggleDebugRef,
    stopDebugRef,
    restartDebugRef,
    debugCommandRef,
  }: MonacoDocumentActionHandlers,
): monaco.IDisposable[] {
  const descriptors: monaco.editor.IActionDescriptor[] = [
    {
      id: 'office-agentic.code.save',
      label: 'Save File',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS],
      run: () => {
        void saveCurrentRef.current().catch((error: unknown) => {
          console.error('[CodeEditor] Save failed:', error)
        })
      },
    },
    {
      id: 'office-agentic.code.next-tab',
      label: 'Next Tab',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.Tab],
      run: () => { onShellNextTabRef.current?.() },
    },
    {
      id: 'office-agentic.code.previous-tab',
      label: 'Previous Tab',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.Tab],
      run: () => { onShellPreviousTabRef.current?.() },
    },
    {
      id: 'office-agentic.code.close-tab',
      label: 'Close Tab',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyW],
      run: () => { onShellCloseTabRef.current?.() },
    },
    {
      id: 'office-agentic.code.run',
      label: 'Run Code',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt | monaco.KeyCode.KeyN],
      run: () => { void executeCommandRef.current('run') },
    },
    {
      id: 'office-agentic.code.definition',
      label: 'Go to Definition',
      keybindings: [monaco.KeyCode.F12],
      run: () => { void executeCommandRef.current('definition') },
    },
    {
      id: 'office-agentic.code.implementation',
      label: 'Go to Implementation',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.F12],
      run: () => { void executeCommandRef.current('implementation') },
    },
    {
      id: 'office-agentic.code.references',
      label: 'Peek References',
      keybindings: [monaco.KeyMod.Shift | monaco.KeyCode.F12],
      run: () => { void executeCommandRef.current('references') },
    },
    {
      id: 'office-agentic.code.all-references',
      label: 'Find All References',
      keybindings: [monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.F12],
      run: () => { void executeCommandRef.current('all-references') },
    },
    {
      id: 'office-agentic.code.call-hierarchy',
      label: 'Show Call Hierarchy',
      keybindings: [monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyH],
      run: () => { void executeCommandRef.current('call-hierarchy') },
    },
    {
      id: 'office-agentic.code.inline-chat',
      label: 'Open Inline Chat',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyI],
      run: () => { void executeCommandRef.current('inline-chat') },
    },
    {
      id: 'office-agentic.code.rename',
      label: 'Rename Symbol',
      keybindings: [monaco.KeyCode.F2],
      run: () => { void executeCommandRef.current('rename') },
    },
    {
      id: 'office-agentic.code.change-all',
      label: 'Change All Occurrences',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.F2],
      run: () => { void executeCommandRef.current('change-all') },
    },
    {
      id: 'office-agentic.code.refactor',
      label: 'Refactor',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyR],
      run: () => { void executeCommandRef.current('refactor') },
    },
    {
      id: 'office-agentic.code.debug-toggle',
      label: 'Start or Continue Debugging',
      keybindings: [monaco.KeyCode.F5],
      run: () => { toggleDebugRef.current() },
    },
    {
      id: 'office-agentic.code.debug-stop',
      label: 'Stop Debugging',
      keybindings: [monaco.KeyMod.Shift | monaco.KeyCode.F5],
      run: () => { void stopDebugRef.current() },
    },
    {
      id: 'office-agentic.code.debug-step-over',
      label: 'Step Over',
      keybindings: [monaco.KeyCode.F10],
      run: () => { debugCommandRef.current('step-over') },
    },
    {
      id: 'office-agentic.code.debug-step-into',
      label: 'Step Into',
      keybindings: [monaco.KeyCode.F11],
      run: () => { debugCommandRef.current('step-into') },
    },
    {
      id: 'office-agentic.code.debug-step-out',
      label: 'Step Out',
      keybindings: [monaco.KeyMod.Shift | monaco.KeyCode.F11],
      run: () => { debugCommandRef.current('step-out') },
    },
    {
      id: 'office-agentic.code.debug-restart',
      label: 'Restart Debugging',
      keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.F5],
      run: () => {
        void restartDebugRef.current()
      },
    },
  ]

  return descriptors.map((descriptor) => editor.addAction(descriptor))
}

interface MonacoDocumentOptions extends MonacoDocumentActionHandlers {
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
    notifyCodeEditorMounted()
    let cancelled = false
    let editor: monaco.editor.IStandaloneCodeEditor | null = null
    let retainedModel: monaco.editor.ITextModel | null = null
    let releasedModel = false
    let dirtyDuringMount = false
    let loadedStat: { size: number; modifiedAt: number } | null = null
    let loadedBytes = 0
    const cacheKey = pathKey(filePath)
    unmountedRef.current = false
    const disposables: monaco.IDisposable[] = []
    const uri = monaco.Uri.file(filePath)
    const uriKey = uri.toString()
    const retainModel = (model: monaco.editor.ITextModel): void => {
      if (retainedModel) return
      retainedModel = model
      retainMonacoModelRef(uriKey)
    }
    const releaseModel = (): void => {
      if (releasedModel || !retainedModel) return
      releasedModel = true
      const currentModel = retainedModel
      retainedModel = null
      releaseManagedMonacoModel({
        model: currentModel,
        cacheKey,
        dirty: dirtyDuringMount,
        nonUtf8: nonUtf8Ref.current,
        stat: loadedStat,
        bytes: loadedBytes,
      })
    }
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
        let model: monaco.editor.ITextModel | null = null
        const cached = cachedCodeModels.get(cacheKey)
        if (cached && !cached.model.isDisposed()) {
          const stat = await tryStatCodeFile(filePath)
          if (cancelled) return
          // Re-verify cache membership and non-disposal after awaiting stat in
          // case tab close/save evicted and disposed this model mid-flight.
          if (
            stat
            && cachedCodeModels.get(cacheKey) === cached
            && !cached.model.isDisposed()
            && stat.size === cached.size
            && stat.modifiedAt === cached.modifiedAt
          ) {
            removeCachedCodeModelEntry(cacheKey, false)
            model = cached.model
            retainModel(model)
            monaco.editor.setModelLanguage(model, language.language)
            nonUtf8Ref.current = cached.nonUtf8
            loadedStat = stat
            loadedBytes = cached.bytes
          } else if (cachedCodeModels.get(cacheKey) === cached) {
            removeCachedCodeModelEntry(cacheKey, true)
          }
        } else if (cached) {
          removeCachedCodeModelEntry(cacheKey, false)
        }

        if (!model) {
          const existing = monaco.editor.getModel(uri)
          if (existing && !existing.isDisposed()) {
            model = existing
            retainModel(model)
            monaco.editor.setModelLanguage(model, language.language)
            nonUtf8Ref.current = false
            loadedBytes = model.getValueLength()
            loadedStat = await tryStatCodeFile(filePath)
            if (cancelled) {
              releaseModel()
              return
            }
          } else {
            const statPromise = tryStatCodeFile(filePath)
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
            const raced = monaco.editor.getModel(uri)
            if (raced && !raced.isDisposed()) {
              model = raced
              monaco.editor.setModelLanguage(model, language.language)
            } else {
              model = monaco.editor.createModel(decodeSource(bytes), language.language, uri)
            }
            retainModel(model)
            loadedBytes = bytes.byteLength
            loadedStat = await statPromise
            if (cancelled) {
              releaseModel()
              return
            }
          }
        }
        if (cancelled) {
          releaseModel()
          return
        }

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
            dirtyDuringMount = true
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

        disposables.push(
          ...registerMonacoDocumentActions(editor, {
            saveCurrentRef,
            onShellNextTabRef,
            onShellPreviousTabRef,
            onShellCloseTabRef,
            executeCommandRef,
            toggleDebugRef,
            stopDebugRef,
            restartDebugRef,
            debugCommandRef,
          }),
        )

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
      releaseModel()
      if (modelRef.current?.uri.toString() === uriKey) {
        modelRef.current = null
      }
      decorationsRef.current = null
      notifyCodeEditorUnmounted()
    }
  }, [filePath, language])
}
