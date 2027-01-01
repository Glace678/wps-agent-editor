import CssWorker from 'monaco-editor/languages/features/css/css.worker.js?worker'
import HtmlWorker from 'monaco-editor/languages/features/html/html.worker.js?worker'
import JsonWorker from 'monaco-editor/languages/features/json/json.worker.js?worker'
import TypeScriptWorker from 'monaco-editor/languages/features/typescript/ts.worker.js?worker'
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'
import { registerCacheEvictionParticipant } from '@/lib/cache-lifecycle'

type MonacoEnvironmentGlobal = typeof globalThis & {
  MonacoEnvironment?: {
    getWorker: (moduleId: string, label: string) => Worker
  }
}

export type MonacoWorkerLanguage = 'typescript' | 'javascript' | 'json' | 'css' | 'html'

export const DEFAULT_IDLE_MONACO_WORKER_TIMEOUT_MS = 15_000

const activeWorkersByLanguage = new Map<MonacoWorkerLanguage, Set<Worker>>()
const idleTeardownHooks = new Set<() => void>()
const languageTeardownHooks = new Set<(languageId: MonacoWorkerLanguage) => void>()
const activeCodeEditorsByLanguage = new Map<MonacoWorkerLanguage, number>()
const languageIdleTimers = new Map<MonacoWorkerLanguage, ReturnType<typeof setTimeout>>()
let activeCodeEditorCount = 0
let idleTeardownTimer: ReturnType<typeof setTimeout> | null = null
let configuredIdleTimeoutMs = DEFAULT_IDLE_MONACO_WORKER_TIMEOUT_MS

export function normalizeMonacoWorkerLanguage(
  languageId: string | undefined,
): MonacoWorkerLanguage | null {
  switch (languageId) {
    case 'typescript':
      return 'typescript'
    case 'javascript':
      return 'javascript'
    case 'json':
      return 'json'
    case 'css':
    case 'scss':
    case 'less':
      return 'css'
    case 'html':
    case 'handlebars':
    case 'razor':
      return 'html'
    default:
      return null
  }
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    ;(timer as { unref?: () => void }).unref?.()
  }
}

function trackWorker(languageId: MonacoWorkerLanguage, worker: Worker): Worker {
  let bucket = activeWorkersByLanguage.get(languageId)
  if (!bucket) {
    bucket = new Set<Worker>()
    activeWorkersByLanguage.set(languageId, bucket)
  }
  bucket.add(worker)

  const originalTerminate = worker.terminate.bind(worker)
  let terminated = false
  worker.terminate = () => {
    if (terminated) {
      return
    }
    terminated = true
    const currentBucket = activeWorkersByLanguage.get(languageId)
    if (currentBucket) {
      currentBucket.delete(worker)
      if (currentBucket.size === 0) {
        activeWorkersByLanguage.delete(languageId)
      }
    }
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

function clearLanguageIdleTimer(languageId: MonacoWorkerLanguage): void {
  const timer = languageIdleTimers.get(languageId)
  if (timer !== undefined) {
    clearTimeout(timer)
    languageIdleTimers.delete(languageId)
  }
}

function clearAllLanguageIdleTimers(): void {
  for (const timer of languageIdleTimers.values()) {
    clearTimeout(timer)
  }
  languageIdleTimers.clear()
}

function scheduleLanguageIdleReclaim(languageId: MonacoWorkerLanguage, delayMs: number): void {
  clearLanguageIdleTimer(languageId)
  const timer = setTimeout(() => {
    languageIdleTimers.delete(languageId)
    if ((activeCodeEditorsByLanguage.get(languageId) ?? 0) === 0) {
      reclaimIdleMonacoLanguageWorkers(languageId)
    }
  }, delayMs)
  unrefTimer(timer)
  languageIdleTimers.set(languageId, timer)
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
    if (normalized === null) {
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
  if (normalized === null) {
    return 0
  }
  return activeCodeEditorsByLanguage.get(normalized) ?? 0
}

export function reclaimIdleMonacoLanguageWorkers(languageId: string): number {
  const normalized = normalizeMonacoWorkerLanguage(languageId)
  if (normalized === null) {
    return 0
  }
  clearLanguageIdleTimer(normalized)
  if ((activeCodeEditorsByLanguage.get(normalized) ?? 0) > 0) {
    return 0
  }

  const bucket = activeWorkersByLanguage.get(normalized)
  if (!bucket || bucket.size === 0) {
    return 0
  }

  const workersBeforeHooks = bucket.size
  for (const hook of [...languageTeardownHooks]) {
    try {
      hook(normalized)
    } catch {
      // Best-effort cleanup so remaining language teardown hooks and worker termination still execute.
    }
  }

  let terminatedCount = Math.max(0, workersBeforeHooks - bucket.size)
  for (const worker of [...bucket]) {
    try {
      worker.terminate()
    } catch {
      // Best-effort fallback if an already-closed worker throws on terminate().
      bucket.delete(worker)
    }
    terminatedCount += 1
  }
  if (bucket.size === 0) {
    activeWorkersByLanguage.delete(normalized)
  }
  return terminatedCount
}

export function reclaimAllIdleMonacoLanguageWorkers(): number {
  let reclaimedCount = 0
  for (const languageId of [...activeWorkersByLanguage.keys()]) {
    if ((activeCodeEditorsByLanguage.get(languageId) ?? 0) === 0) {
      reclaimedCount += reclaimIdleMonacoLanguageWorkers(languageId)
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

  const workersBeforeHooks = getActiveMonacoWorkerCount()
  for (const hook of [...idleTeardownHooks]) {
    try {
      hook()
    } catch {
      // Best-effort cleanup so remaining hooks and worker termination still execute.
    }
  }

  let terminatedCount = Math.max(0, workersBeforeHooks - getActiveMonacoWorkerCount())
  for (const [languageId, bucket] of [...activeWorkersByLanguage.entries()]) {
    for (const worker of [...bucket]) {
      try {
        worker.terminate()
      } catch {
        // Best-effort fallback if an already-closed worker throws on terminate().
        bucket.delete(worker)
      }
      terminatedCount += 1
    }
    if (bucket.size === 0) {
      activeWorkersByLanguage.delete(languageId)
    }
  }
  return terminatedCount
}

export function notifyCodeEditorMounted(languageId?: string): void {
  activeCodeEditorCount += 1
  clearIdleTeardownTimer()
  const normalized = normalizeMonacoWorkerLanguage(languageId)
  if (normalized !== null) {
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
  const delay = Math.max(0, timeoutMs)

  let languageBecameIdle = false
  if (normalized !== null) {
    const nextLanguageCount = Math.max(0, (activeCodeEditorsByLanguage.get(normalized) ?? 0) - 1)
    if (nextLanguageCount === 0) {
      activeCodeEditorsByLanguage.delete(normalized)
      languageBecameIdle = true
    } else {
      activeCodeEditorsByLanguage.set(normalized, nextLanguageCount)
    }
  }

  if (activeCodeEditorCount > 0) {
    if (normalized !== null && languageBecameIdle) {
      scheduleLanguageIdleReclaim(normalized, delay)
    }
    return
  }

  clearIdleTeardownTimer()
  clearAllLanguageIdleTimers()
  idleTeardownTimer = setTimeout(() => {
    idleTeardownTimer = null
    if (activeCodeEditorCount === 0) {
      reclaimIdleMonacoWorkers()
    }
  }, delay)
  unrefTimer(idleTeardownTimer)

  // Also arm the per-language timer after the global timer so a synchronous
  // tab switch (unmount TS -> mount Python in the same React commit) preserves
  // the language idle timer once mount cancels the global timer.
  if (normalized !== null && languageBecameIdle) {
    scheduleLanguageIdleReclaim(normalized, delay)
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
