import CssWorker from 'monaco-editor/languages/features/css/css.worker.js?worker'
import HtmlWorker from 'monaco-editor/languages/features/html/html.worker.js?worker'
import JsonWorker from 'monaco-editor/languages/features/json/json.worker.js?worker'
import TypeScriptWorker from 'monaco-editor/languages/features/typescript/ts.worker.js?worker'
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'
import { registerCacheEvictionParticipant } from '../../lib/cache-lifecycle'

type MonacoEnvironmentGlobal = typeof globalThis & {
  MonacoEnvironment?: {
    getWorker: (moduleId: string, label: string) => Worker
  }
}

export type MonacoWorkerLanguage = 'typescript' | 'javascript' | 'json' | 'css' | 'html'

export const DEFAULT_IDLE_MONACO_WORKER_TIMEOUT_MS = 15_000

const activeWorkersByLanguage = new Map<MonacoWorkerLanguage, Set<Worker>>()
const activeCodeEditorsByLanguage = new Map<MonacoWorkerLanguage, number>()
const languageIdleTimers = new Map<MonacoWorkerLanguage, ReturnType<typeof setTimeout>>()
const idleTeardownHooks = new Set<() => void>()
const languageTeardownHooks = new Set<(languageId: MonacoWorkerLanguage) => void>()
let activeCodeEditorCount = 0
let idleTeardownTimer: ReturnType<typeof setTimeout> | null = null
let configuredIdleTimeoutMs = DEFAULT_IDLE_MONACO_WORKER_TIMEOUT_MS

export function normalizeMonacoWorkerLanguage(
  languageId: string | undefined,
): MonacoWorkerLanguage | null {
  if (languageId === 'typescript') {
    return 'typescript'
  }
  if (languageId === 'javascript') {
    return 'javascript'
  }
  if (languageId === 'json') {
    return 'json'
  }
  if (languageId === 'css' || languageId === 'scss' || languageId === 'less') {
    return 'css'
  }
  if (languageId === 'html' || languageId === 'handlebars' || languageId === 'razor') {
    return 'html'
  }
  return null
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    ;(timer as { unref?: () => void }).unref?.()
  }
}

function removeTrackedWorker(language: MonacoWorkerLanguage, worker: Worker): void {
  const bucket = activeWorkersByLanguage.get(language)
  if (!bucket) {
    return
  }
  bucket.delete(worker)
  if (bucket.size === 0) {
    activeWorkersByLanguage.delete(language)
  }
}

function trackWorker(language: MonacoWorkerLanguage, worker: Worker): Worker {
  let bucket = activeWorkersByLanguage.get(language)
  if (!bucket) {
    bucket = new Set<Worker>()
    activeWorkersByLanguage.set(language, bucket)
  }
  bucket.add(worker)
  const originalTerminate = worker.terminate.bind(worker)
  let terminated = false
  worker.terminate = () => {
    if (terminated) {
      return
    }
    terminated = true
    removeTrackedWorker(language, worker)
    originalTerminate()
  }
  return worker
}

function clearIdleTeardownTimer(): void {
  if (idleTeardownTimer !== null) {
    clearTimeout(idleTeardownTimer)
    idleTeardownTimer = null
  }
}

function clearLanguageIdleTimer(language: MonacoWorkerLanguage): void {
  const timer = languageIdleTimers.get(language)
  if (timer !== undefined) {
    clearTimeout(timer)
    languageIdleTimers.delete(language)
  }
}

function clearAllLanguageIdleTimers(): void {
  for (const timer of languageIdleTimers.values()) {
    clearTimeout(timer)
  }
  languageIdleTimers.clear()
}

export function setIdleMonacoWorkerTimeoutMs(timeoutMs: number): void {
  configuredIdleTimeoutMs = Math.max(0, timeoutMs)
}

export function registerMonacoIdleTeardownHook(hook: () => void): () => void {
  idleTeardownHooks.add(hook)
  return () => {
    idleTeardownHooks.delete(hook)
  }
}

export function registerMonacoLanguageTeardownHook(
  hook: (languageId: MonacoWorkerLanguage) => void,
): () => void {
  languageTeardownHooks.add(hook)
  return () => {
    languageTeardownHooks.delete(hook)
  }
}

export function getActiveMonacoWorkerCount(languageId?: string): number {
  if (languageId !== undefined) {
    const normalized = normalizeMonacoWorkerLanguage(languageId)
    if (!normalized) {
      return 0
    }
    return activeWorkersByLanguage.get(normalized)?.size ?? 0
  }
  let total = 0
  for (const bucket of activeWorkersByLanguage.values()) {
    total += bucket.size
  }
  return total
}

export function getActiveCodeEditorCount(): number {
  return activeCodeEditorCount
}

export function getActiveMonacoLanguageEditorCount(languageId: string): number {
  const normalized = normalizeMonacoWorkerLanguage(languageId)
  if (!normalized) {
    return 0
  }
  return activeCodeEditorsByLanguage.get(normalized) ?? 0
}

export function reclaimIdleMonacoLanguageWorkers(languageId: string): number {
  const normalized = normalizeMonacoWorkerLanguage(languageId)
  if (!normalized) {
    return 0
  }
  if ((activeCodeEditorsByLanguage.get(normalized) ?? 0) > 0) {
    return 0
  }
  clearLanguageIdleTimer(normalized)
  const bucket = activeWorkersByLanguage.get(normalized)
  if (!bucket || bucket.size === 0) {
    return 0
  }

  const trackedBeforeHooks = bucket.size
  for (const hook of [...languageTeardownHooks]) {
    try {
      hook(normalized)
    } catch {
      // Best-effort cleanup so remaining language teardown hooks and worker termination still execute.
    }
  }

  let terminatedCount = 0
  const remaining = activeWorkersByLanguage.get(normalized)
  if (remaining) {
    for (const worker of [...remaining]) {
      try {
        worker.terminate()
      } catch {
        // Worker termination failed; detach from tracking so the bucket does not leak.
        removeTrackedWorker(normalized, worker)
      }
      terminatedCount += 1
    }
  }
  const trackedAfterReclaim = activeWorkersByLanguage.get(normalized)?.size ?? 0
  return Math.max(terminatedCount, trackedBeforeHooks - trackedAfterReclaim)
}

export function reclaimAllIdleMonacoLanguageWorkers(): number {
  let reclaimedCount = 0
  for (const language of [...activeWorkersByLanguage.keys()]) {
    if ((activeCodeEditorsByLanguage.get(language) ?? 0) === 0) {
      reclaimedCount += reclaimIdleMonacoLanguageWorkers(language)
    }
  }
  return reclaimedCount
}

export function reclaimIdleMonacoWorkers(): number {
  clearIdleTeardownTimer()
  if (activeCodeEditorCount > 0) {
    return 0
  }
  clearAllLanguageIdleTimers()

  const trackedBeforeHooks = getActiveMonacoWorkerCount()
  for (const hook of [...idleTeardownHooks]) {
    try {
      hook()
    } catch {
      // Best-effort cleanup so remaining hooks and worker termination still execute.
    }
  }

  let terminatedCount = 0
  for (const [language, bucket] of [...activeWorkersByLanguage.entries()]) {
    for (const worker of [...bucket]) {
      try {
        worker.terminate()
      } catch {
        // Worker termination failed; detach from tracking so the bucket does not leak.
        removeTrackedWorker(language, worker)
      }
      terminatedCount += 1
    }
  }
  return Math.max(terminatedCount, trackedBeforeHooks - getActiveMonacoWorkerCount())
}

export function notifyCodeEditorMounted(languageId?: string): void {
  activeCodeEditorCount += 1
  clearIdleTeardownTimer()
  const normalized = normalizeMonacoWorkerLanguage(languageId)
  if (normalized) {
    activeCodeEditorsByLanguage.set(
      normalized,
      (activeCodeEditorsByLanguage.get(normalized) ?? 0) + 1,
    )
    clearLanguageIdleTimer(normalized)
  }
}

export function notifyCodeEditorUnmounted(
  timeoutMs: number = configuredIdleTimeoutMs,
  languageId?: string,
): void {
  activeCodeEditorCount = Math.max(0, activeCodeEditorCount - 1)
  const normalized = normalizeMonacoWorkerLanguage(languageId)
  let languageCountAfterDecrement = 0
  if (normalized) {
    languageCountAfterDecrement = Math.max(
      0,
      (activeCodeEditorsByLanguage.get(normalized) ?? 0) - 1,
    )
    if (languageCountAfterDecrement === 0) {
      activeCodeEditorsByLanguage.delete(normalized)
    } else {
      activeCodeEditorsByLanguage.set(normalized, languageCountAfterDecrement)
    }
  }

  const delay = Math.max(0, timeoutMs)
  if (activeCodeEditorCount === 0) {
    clearIdleTeardownTimer()
    idleTeardownTimer = setTimeout(() => {
      idleTeardownTimer = null
      if (activeCodeEditorCount === 0) {
        reclaimIdleMonacoWorkers()
      }
    }, delay)
    unrefTimer(idleTeardownTimer)
  }

  // Schedule the per-language timer even when activeCodeEditorCount reaches 0 so
  // switching directly from e.g. .ts to .py in the same React commit cancels the
  // global timer while preserving the per-language reclamation timer.
  if (normalized && languageCountAfterDecrement === 0) {
    clearLanguageIdleTimer(normalized)
    const timer = setTimeout(() => {
      languageIdleTimers.delete(normalized)
      if ((activeCodeEditorsByLanguage.get(normalized) ?? 0) === 0) {
        reclaimIdleMonacoLanguageWorkers(normalized)
      }
    }, delay)
    unrefTimer(timer)
    languageIdleTimers.set(normalized, timer)
  }
}

registerCacheEvictionParticipant({
  id: 'monacoLanguageWorkers',
  evictIdle: () => reclaimAllIdleMonacoLanguageWorkers(),
  clear: () => {
    if (activeCodeEditorCount === 0) {
      reclaimIdleMonacoWorkers()
      return
    }
    reclaimAllIdleMonacoLanguageWorkers()
  },
})

export function configureMonacoEnvironment(): void {
  ;(globalThis as MonacoEnvironmentGlobal).MonacoEnvironment = {
    getWorker(_moduleId, label) {
      if (label === 'json') {
        return trackWorker('json', new JsonWorker())
      }
      if (label === 'css' || label === 'scss' || label === 'less') {
        return trackWorker('css', new CssWorker())
      }
      if (label === 'html' || label === 'handlebars' || label === 'razor') {
        return trackWorker('html', new HtmlWorker())
      }
      if (label === 'typescript') {
        return trackWorker('typescript', new TypeScriptWorker())
      }
      if (label === 'javascript') {
        return trackWorker('javascript', new TypeScriptWorker())
      }
      // Do NOT force-terminate Monaco's singleton EditorWorker on idle: Monaco's
      // EditorWorkerClient holds its instance for the page lifetime with no
      // WorkerManager reset hook, so terminating it leaves editor-worker features
      // (diff, links, word completion) permanently wedged on reopen.
      return new EditorWorker()
    },
  }
}
