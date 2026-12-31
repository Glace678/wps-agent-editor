import { useEffect, useRef } from 'react'
import * as monaco from '../utils/monaco-core'
import '../utils/monaco-contrib'
import { desktopApi } from '@/platform'
import { CodeLanguageDefinition } from '@/lib/code-languages'
import { areShortcutChordsEquivalent, getChordOverrides } from '@/lib/office-shortcuts'
import { pathKey } from '@/lib/path'
import {
  MONACO_MODEL_CACHE_BUDGETS,
  resolveCacheBudget,
} from '@/lib/memory-tier'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'
import { useDebugStore } from '@/stores/debug.store'
import type { DebugCommand } from '@/types/code'
import {
  WHEEL_ZOOM_GESTURE_IDLE_MS,
  accumulateWheelZoomDelta,
  consumeWheelZoomSteps,
  createWheelZoomGestureState,
  normalizeWheelZoomDelta,
} from '@/components/layout/modules/document-zoom-wheel'
import { documentBridge } from '../agent/document-bridge'
import { onPreparedFileCacheInvalidate, readFileBytes } from '../utils/file-io'
import { CODE_FONT_LINE_HEIGHT_RATIO, decodeSource, getDarkTheme } from '../utils/code-editor-constants'
import { installFixedVerticalScrollbar } from '../utils/code-fixed-scrollbar'
import { notifyCodeEditorMounted, notifyCodeEditorUnmounted, registerMonacoIdleTeardownHook } from '../utils/code-monaco-environment'
import { configureMonaco } from '../utils/code-monaco-setup'
import { ensureMonacoLanguage } from '../utils/monaco-languages'
import type { FileBaselineStat } from '../utils/save-conflict'
import type { CodeCommand } from './CodeEditor'

export function isValidUtf8Bytes(bytes: Uint8Array): boolean {
  try {
    const body = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
      ? bytes.subarray(3)
      : bytes
    new TextDecoder('utf-8', { fatal: true }).decode(body)
    return true
  } catch {
    return false
  }
}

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

const MAX_TRACKED_INVALIDATION_PATHS = 512
let cacheInvalidationEpoch = 0
let globalCacheInvalidationEpoch = 0
const pathCacheInvalidationEpochs = new Map<string, number>()

export interface CodeModelCacheInvalidationSnapshot {
  globalEpoch: number
  pathEpoch: number
}

export function getCodeModelCacheInvalidationSnapshot(
  cacheKey: string,
): CodeModelCacheInvalidationSnapshot {
  return {
    globalEpoch: globalCacheInvalidationEpoch,
    pathEpoch: pathCacheInvalidationEpochs.get(cacheKey) ?? 0,
  }
}

export function hasCodeModelCacheInvalidatedSince(
  cacheKey: string,
  snapshot: CodeModelCacheInvalidationSnapshot,
): boolean {
  if (globalCacheInvalidationEpoch !== snapshot.globalEpoch) return true
  return (pathCacheInvalidationEpochs.get(cacheKey) ?? 0) !== snapshot.pathEpoch
}

function recordCodeModelCacheInvalidation(filePath?: string): void {
  cacheInvalidationEpoch += 1
  if (!filePath) {
    globalCacheInvalidationEpoch = cacheInvalidationEpoch
    pathCacheInvalidationEpochs.clear()
    return
  }
  const key = pathKey(filePath)
  pathCacheInvalidationEpochs.delete(key)
  pathCacheInvalidationEpochs.set(key, cacheInvalidationEpoch)
  while (pathCacheInvalidationEpochs.size > MAX_TRACKED_INVALIDATION_PATHS) {
    const oldest = pathCacheInvalidationEpochs.keys().next().value
    if (oldest === undefined) break
    pathCacheInvalidationEpochs.delete(oldest)
  }
}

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
  skipCache?: boolean
  invalidationSnapshot?: CodeModelCacheInvalidationSnapshot
}

export function releaseManagedMonacoModel({
  model,
  cacheKey,
  dirty,
  nonUtf8,
  stat,
  bytes,
  skipCache = false,
  invalidationSnapshot,
}: ManagedMonacoModelReleaseOptions): 'retained' | 'cached' | 'disposed' | 'already-disposed' {
  const uriKey = model.uri.toString()
  const remaining = releaseMonacoModelRef(uriKey)
  if (remaining > 0) return 'retained'
  if (model.isDisposed()) return 'already-disposed'
  const invalidated = skipCache
    || (invalidationSnapshot !== undefined
      && hasCodeModelCacheInvalidatedSince(cacheKey, invalidationSnapshot))
  const budget = currentCodeModelCacheBudget()
  if (
    !invalidated
    && !dirty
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
  recordCodeModelCacheInvalidation(filePath)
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

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

export interface MonacoAnimationState {
  reducedMotion: boolean
  documentHidden: boolean
  editorBlurred: boolean
}

export interface MonacoAnimationOptions {
  smoothScrolling: boolean
  cursorSmoothCaretAnimation: 'on' | 'off'
  cursorBlinking: 'smooth' | 'solid'
}

export function computeCodeLineHeight(fontSize: number): number {
  return Math.round(fontSize * CODE_FONT_LINE_HEIGHT_RATIO)
}

export function resolveMonacoAnimationOptions(state: MonacoAnimationState): MonacoAnimationOptions {
  if (state.reducedMotion) {
    return {
      smoothScrolling: false,
      cursorSmoothCaretAnimation: 'off',
      cursorBlinking: 'solid',
    }
  }
  return {
    smoothScrolling: true,
    cursorSmoothCaretAnimation: 'on',
    cursorBlinking: state.documentHidden || state.editorBlurred ? 'solid' : 'smooth',
  }
}

interface AnimationGuardEditor {
  updateOptions: (options: monaco.editor.IEditorOptions) => void
  onDidBlurEditorWidget?: (listener: () => void) => monaco.IDisposable
  onDidFocusEditorWidget?: (listener: () => void) => monaco.IDisposable
}

interface AnimationGuardEnv {
  win?: Pick<Window, 'matchMedia'> | null
  doc?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'> | null
}

function readReducedMotion(win: Pick<Window, 'matchMedia'> | null | undefined): {
  matches: boolean
  mediaQuery: MediaQueryList | null
} {
  if (!win || typeof win.matchMedia !== 'function') {
    return { matches: false, mediaQuery: null }
  }
  const mediaQuery = win.matchMedia(REDUCED_MOTION_QUERY) ?? null
  return { matches: Boolean(mediaQuery?.matches), mediaQuery }
}

function isDocumentHidden(
  doc: Pick<Document, 'visibilityState'> | null | undefined,
): boolean {
  return doc?.visibilityState === 'hidden'
}

export function installMonacoAnimationGuards(
  editor: AnimationGuardEditor,
  initialOptions?: MonacoAnimationOptions,
  env?: AnimationGuardEnv,
): monaco.IDisposable {
  const win = env && 'win' in env ? env.win : (typeof window !== 'undefined' ? window : null)
  const doc = env && 'doc' in env ? env.doc : (typeof document !== 'undefined' ? document : null)
  const { matches, mediaQuery } = readReducedMotion(win)
  let reducedMotion = matches
  let documentHidden = isDocumentHidden(doc)
  let editorBlurred = false
  let lastOptions: MonacoAnimationOptions = initialOptions ?? resolveMonacoAnimationOptions({
    reducedMotion,
    documentHidden,
    editorBlurred,
  })

  const sync = () => {
    const next = resolveMonacoAnimationOptions({
      reducedMotion,
      documentHidden,
      editorBlurred,
    })
    if (
      next.smoothScrolling === lastOptions.smoothScrolling
      && next.cursorSmoothCaretAnimation === lastOptions.cursorSmoothCaretAnimation
      && next.cursorBlinking === lastOptions.cursorBlinking
    ) {
      return
    }
    lastOptions = next
    editor.updateOptions(next)
  }

  const onMotionChange = (event?: MediaQueryListEvent) => {
    reducedMotion = typeof event?.matches === 'boolean'
      ? event.matches
      : Boolean(mediaQuery?.matches)
    sync()
  }

  const onVisibilityChange = () => {
    documentHidden = isDocumentHidden(doc)
    sync()
  }

  if (mediaQuery) {
    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', onMotionChange)
    } else if (typeof mediaQuery.addListener === 'function') {
      mediaQuery.addListener(onMotionChange)
    }
  }
  doc?.addEventListener('visibilitychange', onVisibilityChange)

  const blurDisposable = editor.onDidBlurEditorWidget?.(() => {
    editorBlurred = true
    sync()
  })
  const focusDisposable = editor.onDidFocusEditorWidget?.(() => {
    editorBlurred = false
    sync()
  })

  return {
    dispose() {
      if (mediaQuery) {
        if (typeof mediaQuery.removeEventListener === 'function') {
          mediaQuery.removeEventListener('change', onMotionChange)
        } else if (typeof mediaQuery.removeListener === 'function') {
          mediaQuery.removeListener(onMotionChange)
        }
      }
      doc?.removeEventListener('visibilitychange', onVisibilityChange)
      blurDisposable?.dispose()
      focusDisposable?.dispose()
    },
  }
}

export interface MonacoDocumentActionHandlers {
  saveCurrentRef: React.MutableRefObject<() => Promise<void>>
  printCurrentRef?: React.MutableRefObject<(() => void) | undefined>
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
    printCurrentRef,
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
    ...(printCurrentRef
      ? [
          {
            id: 'office-agentic.code.print',
            label: 'Print File',
            keybindings: [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyP],
            run: () => {
              const printOverride = getChordOverrides()['file.print']
              if (printOverride && !areShortcutChordsEquivalent(printOverride, 'Ctrl+P')) {
                return
              }
              if (printCurrentRef.current) {
                printCurrentRef.current()
              } else {
                window.print()
              }
            },
          },
        ]
      : []),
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

export function readMonacoAlternativeVersionId(
  model: monaco.editor.ITextModel | null | undefined,
): number | null {
  if (!model || model.isDisposed()) return null
  return typeof model.getAlternativeVersionId === 'function'
    ? model.getAlternativeVersionId()
    : null
}

interface MonacoDocumentOptions extends MonacoDocumentActionHandlers {
  editorHostRef: React.RefObject<HTMLDivElement>
  language: CodeLanguageDefinition|null
  unmountedRef: React.MutableRefObject<boolean>
  filePath: string
  modelRef: React.MutableRefObject<monaco.editor.ITextModel | null>
  setLoadState: React.Dispatch<React.SetStateAction<"loading" | "error" | "ready">>
  nonUtf8Ref: React.MutableRefObject<boolean>
  baselineStatRef: React.MutableRefObject<FileBaselineStat | null>
  suppressDirtyRef: React.MutableRefObject<boolean>
  savedAlternativeVersionIdRef: React.MutableRefObject<number | null>
  editorRef: React.MutableRefObject<monaco.editor.IStandaloneCodeEditor | null>
  decorationsRef: React.MutableRefObject<monaco.editor.IEditorDecorationsCollection | null>
  onDirtyRef: React.MutableRefObject<() => void>
  onDirtyChangeRef?: React.MutableRefObject<((dirty: boolean) => void) | undefined>
  setCursor: React.Dispatch<React.SetStateAction<{ line: number; column: number; }>>
  setContextMenu: React.Dispatch<React.SetStateAction<{ x: number; y: number; } | null>>
  debuggable: boolean
  onReadyRef: React.MutableRefObject<() => void>
  fontSize: number
  changeFontSize: (delta: number) => void
}

export function installMonacoWheelZoom(
  host: Pick<HTMLElement, 'addEventListener' | 'removeEventListener'>,
  changeFontSize: (delta: number) => void,
): { dispose: () => void } {
  let wheelGesture = createWheelZoomGestureState()
  let pendingSteps = 0
  let wheelRafId: number | null = null
  let wheelIdleTimer: ReturnType<typeof setTimeout> | null = null

  const flushWheelZoom = () => {
    wheelRafId = null
    const steps = pendingSteps
    pendingSteps = 0
    if (steps !== 0) {
      changeFontSize(-steps)
    }
  }

  const onWheel = (event: WheelEvent) => {
    if (!event.ctrlKey && !event.metaKey) return
    event.preventDefault()
    event.stopPropagation()
    const delta = normalizeWheelZoomDelta(event.deltaY, event.deltaMode)
    if (delta === 0) return

    const direction = Math.sign(delta) as -1 | 1
    wheelGesture = accumulateWheelZoomDelta(wheelGesture, delta)
    if (pendingSteps !== 0 && Math.sign(pendingSteps) !== direction) {
      pendingSteps = 0
    }

    if (wheelIdleTimer !== null) clearTimeout(wheelIdleTimer)
    wheelIdleTimer = setTimeout(() => {
      wheelGesture = createWheelZoomGestureState()
      wheelIdleTimer = null
    }, WHEEL_ZOOM_GESTURE_IDLE_MS)

    const { steps, remainder } = consumeWheelZoomSteps(wheelGesture.accumulatedDelta)
    wheelGesture = {
      accumulatedDelta: remainder,
      direction: remainder === 0 ? 0 : wheelGesture.direction,
    }
    if (steps === 0) return

    pendingSteps += steps
    if (wheelRafId !== null) return
    wheelRafId = requestAnimationFrame(flushWheelZoom)
  }

  host.addEventListener('wheel', onWheel, { passive: false, capture: true })

  return {
    dispose: () => {
      host.removeEventListener('wheel', onWheel, { capture: true })
      if (wheelRafId !== null) {
        cancelAnimationFrame(wheelRafId)
        wheelRafId = null
      }
      if (wheelIdleTimer !== null) {
        clearTimeout(wheelIdleTimer)
        wheelIdleTimer = null
      }
      wheelGesture = createWheelZoomGestureState()
      pendingSteps = 0
    },
  }
}

export function useMonacoDocument({
    editorHostRef, language, unmountedRef, filePath, modelRef, setLoadState, nonUtf8Ref,
    baselineStatRef, suppressDirtyRef, savedAlternativeVersionIdRef, editorRef,
    decorationsRef, onDirtyRef, onDirtyChangeRef, setCursor, setContextMenu, debuggable, saveCurrentRef, printCurrentRef,
    onShellNextTabRef, onShellPreviousTabRef, onShellCloseTabRef, executeCommandRef, toggleDebugRef,
    stopDebugRef, restartDebugRef, debugCommandRef, onReadyRef, fontSize, changeFontSize
}: MonacoDocumentOptions) {
  const fontSizeRef = useRef(fontSize)
  fontSizeRef.current = fontSize

  useEffect(() => {
    const editor = editorRef.current
    if (!editor) return
    editor.updateOptions({
      fontSize,
      lineHeight: computeCodeLineHeight(fontSize),
    })
  }, [editorRef, fontSize])

  useEffect(() => {
    configureMonaco()
    const host = editorHostRef.current
    if (!host || !language) return
    notifyCodeEditorMounted()
    baselineStatRef.current = null
    let cancelled = false
    let editor: monaco.editor.IStandaloneCodeEditor | null = null
    let retainedModel: monaco.editor.ITextModel | null = null
    let releasedModel = false
    let dirtyDuringMount = false
    let loadedStat: { size: number; modifiedAt: number } | null = null
    let loadedBytes = 0
    const cacheKey = pathKey(filePath)
    const mountInvalidationSnapshot = getCodeModelCacheInvalidationSnapshot(cacheKey)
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
      const currentVersionId = readMonacoAlternativeVersionId(currentModel)
      const isDirtyAtRelease =
        savedAlternativeVersionIdRef.current !== null && currentVersionId !== null
          ? currentVersionId !== savedAlternativeVersionIdRef.current
          : dirtyDuringMount
      releaseManagedMonacoModel({
        model: currentModel,
        cacheKey,
        dirty: isDirtyAtRelease,
        nonUtf8: nonUtf8Ref.current,
        stat: loadedStat,
        bytes: loadedBytes,
        invalidationSnapshot: mountInvalidationSnapshot,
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
        const languagePromise = ensureMonacoLanguage(language.language)
        let model: monaco.editor.ITextModel | null = null
        const cached = cachedCodeModels.get(cacheKey)
        if (cached && !cached.model.isDisposed()) {
          const [stat, resolvedLanguage] = await Promise.all([
            tryStatCodeFile(filePath),
            languagePromise,
          ])
          if (cancelled) {
            return
          }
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
            monaco.editor.setModelLanguage(model, resolvedLanguage)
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
            nonUtf8Ref.current = false
            loadedBytes = model.getValueLength()
            const [stat, resolvedLanguage] = await Promise.all([
              tryStatCodeFile(filePath),
              languagePromise,
            ])
            if (cancelled) {
              releaseModel()
              return
            }
            monaco.editor.setModelLanguage(model, resolvedLanguage)
            loadedStat = stat
          } else {
            const statPromise = tryStatCodeFile(filePath)
            const [bytes, resolvedLanguage] = await Promise.all([
              readFileBytes(filePath),
              languagePromise,
            ])
            if (cancelled) {
              return
            }
            // Detect non-UTF-8 content so we can fail closed on save instead of
            // silently corrupting the file by re-encoding it as UTF-8.
            nonUtf8Ref.current = !isValidUtf8Bytes(bytes)
            const raced = monaco.editor.getModel(uri)
            if (raced && !raced.isDisposed()) {
              model = raced
              monaco.editor.setModelLanguage(model, resolvedLanguage)
            } else {
              model = monaco.editor.createModel(decodeSource(bytes), resolvedLanguage, uri)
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
        baselineStatRef.current = loadedStat
        savedAlternativeVersionIdRef.current = readMonacoAlternativeVersionId(model)
        dirtyDuringMount = false
        documentBridge.setPlainText(model.getValue(), filePath, 'system')
        const currentFontSize = fontSizeRef.current
        const initialAnimationOptions = resolveMonacoAnimationOptions({
          reducedMotion: readReducedMotion(typeof window !== 'undefined' ? window : null).matches,
          documentHidden: isDocumentHidden(typeof document !== 'undefined' ? document : null),
          editorBlurred: false,
        })
        editor = monaco.editor.create(host, {
          model,
          theme: getDarkTheme() ? 'officeagentic-code-dark' : 'officeagentic-code-light',
          automaticLayout: true,
          contextmenu: false,
          fontFamily: 'Cascadia Code, Consolas, monospace',
          fontSize: currentFontSize,
          lineHeight: computeCodeLineHeight(currentFontSize),
          fontLigatures: true,
          minimap: { enabled: true, maxColumn: 100, renderCharacters: false },
          bracketPairColorization: { enabled: true, independentColorPoolPerBracketType: true },
          guides: { bracketPairs: true, indentation: true },
          folding: true,
          glyphMargin: true,
          stickyScroll: { enabled: true },
          smoothScrolling: initialAnimationOptions.smoothScrolling,
          cursorSmoothCaretAnimation: initialAnimationOptions.cursorSmoothCaretAnimation,
          cursorBlinking: initialAnimationOptions.cursorBlinking,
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
        disposables.push(installMonacoAnimationGuards(editor, initialAnimationOptions))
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
          pushUndoStop: () => {
            model.pushStackElement()
          },
          getAlternativeVersionId: () => model.getAlternativeVersionId(),
          undo: () => {
            editor?.trigger('agent-rollback', 'undo', null)
          },
          captureHistorySnapshot: () => {
            const service = (model as unknown as {
              _undoRedoService?: { createSnapshot?: (resource: unknown) => unknown }
            })._undoRedoService
            return typeof service?.createSnapshot === 'function'
              ? service.createSnapshot(model.uri)
              : null
          },
          truncateRedoToSnapshot: (snapshot) => {
            if (!snapshot) return false
            const service = (model as unknown as {
              _undoRedoService?: { restoreSnapshot?: (snap: unknown) => void }
            })._undoRedoService
            if (typeof service?.restoreSnapshot !== 'function') return false
            service.restoreSnapshot(snapshot)
            return true
          },
        }, filePath)
        decorationsRef.current = editor.createDecorationsCollection([])
        disposables.push(installFixedVerticalScrollbar(editor, host))
        const savedViewState = viewStates.get(pathKey(filePath))
        if (savedViewState) editor.restoreViewState(savedViewState)

        disposables.push(
          editor.onDidChangeModelContent(() => {
            if (suppressDirtyRef.current) return
            const currentVersionId = readMonacoAlternativeVersionId(model)
            const nextDirty =
              savedAlternativeVersionIdRef.current !== null && currentVersionId !== null
                ? currentVersionId !== savedAlternativeVersionIdRef.current
                : true
            dirtyDuringMount = nextDirty
            documentBridge.setPlainText(model.getValue(), filePath)
            if (onDirtyChangeRef?.current) onDirtyChangeRef.current(nextDirty)
            else if (nextDirty) onDirtyRef.current()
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
            printCurrentRef,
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

    const wheelZoom = installMonacoWheelZoom(host, changeFontSize)

    return () => {
      cancelled = true
      unmountedRef.current = true
      baselineStatRef.current = null
      unsubscribePlainText()
      documentBridge.clear()
      wheelZoom.dispose()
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
