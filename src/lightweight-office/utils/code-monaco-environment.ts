import CssWorker from 'monaco-editor/languages/features/css/css.worker.js?worker'
import HtmlWorker from 'monaco-editor/languages/features/html/html.worker.js?worker'
import JsonWorker from 'monaco-editor/languages/features/json/json.worker.js?worker'
import TypeScriptWorker from 'monaco-editor/languages/features/typescript/ts.worker.js?worker'
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'

type MonacoEnvironmentGlobal = typeof globalThis & {
  MonacoEnvironment?: {
    getWorker: (moduleId: string, label: string) => Worker
  }
}

export const DEFAULT_IDLE_MONACO_WORKER_TIMEOUT_MS = 15_000

const activeWorkers = new Set<Worker>()
const idleTeardownHooks = new Set<() => void>()
let activeCodeEditorCount = 0
let idleTeardownTimer: ReturnType<typeof setTimeout> | null = null
let configuredIdleTimeoutMs = DEFAULT_IDLE_MONACO_WORKER_TIMEOUT_MS

function trackWorker(worker: Worker): Worker {
  activeWorkers.add(worker)
  const originalTerminate = worker.terminate.bind(worker)
  let terminated = false
  worker.terminate = () => {
    if (terminated) return
    terminated = true
    activeWorkers.delete(worker)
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

export function setIdleMonacoWorkerTimeoutMs(timeoutMs: number): void {
  configuredIdleTimeoutMs = Math.max(0, timeoutMs)
}

export function registerMonacoIdleTeardownHook(hook: () => void): () => void {
  idleTeardownHooks.add(hook)
  return () => {
    idleTeardownHooks.delete(hook)
  }
}

export function getActiveMonacoWorkerCount(): number {
  return activeWorkers.size
}

export function getActiveCodeEditorCount(): number {
  return activeCodeEditorCount
}

export function reclaimIdleMonacoWorkers(): number {
  clearIdleTeardownTimer()
  if (activeCodeEditorCount > 0) return 0

  for (const hook of [...idleTeardownHooks]) {
    try {
      hook()
    } catch {
      // Best-effort cleanup so remaining hooks and worker termination still execute.
    }
  }

  let terminatedCount = 0
  for (const worker of [...activeWorkers]) {
    try {
      worker.terminate()
    } catch {
      activeWorkers.delete(worker)
    }
    terminatedCount += 1
  }
  return terminatedCount
}

export function notifyCodeEditorMounted(): void {
  activeCodeEditorCount += 1
  clearIdleTeardownTimer()
}

export function notifyCodeEditorUnmounted(timeoutMs = configuredIdleTimeoutMs): void {
  activeCodeEditorCount = Math.max(0, activeCodeEditorCount - 1)
  if (activeCodeEditorCount > 0) return
  clearIdleTeardownTimer()
  const delay = Math.max(0, timeoutMs)
  idleTeardownTimer = setTimeout(() => {
    idleTeardownTimer = null
    if (activeCodeEditorCount === 0) {
      reclaimIdleMonacoWorkers()
    }
  }, delay)
}

export function configureMonacoEnvironment(): void {
  ;(globalThis as MonacoEnvironmentGlobal).MonacoEnvironment = {
    getWorker(_moduleId, label) {
      let worker: Worker
      if (label === 'json') worker = new JsonWorker()
      else if (label === 'css' || label === 'scss' || label === 'less') worker = new CssWorker()
      else if (label === 'html' || label === 'handlebars' || label === 'razor') worker = new HtmlWorker()
      else if (label === 'typescript' || label === 'javascript') worker = new TypeScriptWorker()
      else worker = new EditorWorker()
      return trackWorker(worker)
    },
  }
}
