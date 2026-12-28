import { getDocKind } from './file-io'

type PreloadableEditorKind = 'word' | 'excel' | 'slide' | 'pdf' | 'text' | 'code'

type IdleHost = typeof globalThis & {
  requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number
  cancelIdleCallback?: (id: number) => void
}

type IdleHandle =
  | { kind: 'idle'; id: number }
  | { kind: 'timeout'; id: ReturnType<typeof setTimeout> }

const HOVER_IDLE_TIMEOUT_MS = 1000
const HOVER_IDLE_FALLBACK_MS = 16

const loadedKinds = new Set<PreloadableEditorKind>()
const inFlightKinds = new Set<PreloadableEditorKind>()
let speculativeInFlightKind: PreloadableEditorKind | null = null
let queuedSpeculativeKind: PreloadableEditorKind | null = null
let hoverPreloadTimer: ReturnType<typeof setTimeout> | null = null
let hoverIdleHandle: IdleHandle | null = null

const EDITOR_LOADERS: Record<PreloadableEditorKind, () => Promise<unknown>> = {
  word: () => import('../editors/WordEditor'),
  excel: () => import('../editors/ExcelEditor'),
  slide: () => import('../editors/PresentationViewer'),
  pdf: () => import('../editors/PdfViewer'),
  code: () => import('../editors/CodeEditor'),
  text: () => import('../editors/TextEditor'),
}

function isPanelResizing(): boolean {
  return (
    typeof document !== 'undefined'
    && Boolean(document.querySelector('[data-panel-resizing="true"]'))
  )
}

/**
 * Matches `detectMemoryTier` in `@/lib/memory-tier`:
 * - `<= 2 GiB`: low
 * - `< 8 GiB`: medium
 * - `>= 8 GiB` or unavailable: high
 */
function isConstrainedMemoryTier(): boolean {
  const reported =
    typeof navigator !== 'undefined'
      ? (navigator as Navigator & { deviceMemory?: number }).deviceMemory
      : undefined
  if (typeof reported !== 'number' || !Number.isFinite(reported) || reported <= 0) {
    return false
  }
  return reported < 8
}

function shouldSkipSpeculativeHoverPreload(kind: PreloadableEditorKind): boolean {
  return kind === 'word' && isConstrainedMemoryTier()
}

function cancelPendingIdlePreload(): void {
  if (hoverIdleHandle === null) return
  const handle = hoverIdleHandle
  hoverIdleHandle = null
  if (handle.kind === 'idle') {
    ;(globalThis as IdleHost).cancelIdleCallback?.(handle.id)
  } else {
    clearTimeout(handle.id)
  }
}

function scheduleIdlePreload(callback: () => void): void {
  cancelPendingIdlePreload()
  const host = globalThis as IdleHost
  if (typeof host.requestIdleCallback === 'function') {
    const id = host.requestIdleCallback(() => {
      hoverIdleHandle = null
      callback()
    }, { timeout: HOVER_IDLE_TIMEOUT_MS })
    hoverIdleHandle = { kind: 'idle', id }
    return
  }
  const id = setTimeout(() => {
    hoverIdleHandle = null
    callback()
  }, HOVER_IDLE_FALLBACK_MS)
  hoverIdleHandle = { kind: 'timeout', id }
}

function drainQueuedSpeculativePreload(): void {
  const nextKind = queuedSpeculativeKind
  if (nextKind === null) return
  if (loadedKinds.has(nextKind) || inFlightKinds.has(nextKind) || isPanelResizing()) {
    queuedSpeculativeKind = null
    return
  }
  queuedSpeculativeKind = null
  scheduleIdlePreload(() => {
    enqueueSpeculativePreload(nextKind)
  })
}

function startEditorLoad(kind: PreloadableEditorKind, speculative: boolean): void {
  if (loadedKinds.has(kind) || inFlightKinds.has(kind)) return
  inFlightKinds.add(kind)
  if (speculative) {
    speculativeInFlightKind = kind
  }
  void EDITOR_LOADERS[kind]()
    .then(() => {
      loadedKinds.add(kind)
    })
    .catch(() => {
      // Leave unloaded so future opens or preloads can retry cleanly.
    })
    .finally(() => {
      inFlightKinds.delete(kind)
      if (speculative && speculativeInFlightKind === kind) {
        speculativeInFlightKind = null
        drainQueuedSpeculativePreload()
      }
    })
}

function enqueueSpeculativePreload(kind: PreloadableEditorKind): void {
  if (loadedKinds.has(kind) || inFlightKinds.has(kind)) return
  if (shouldSkipSpeculativeHoverPreload(kind)) {
    queuedSpeculativeKind = null
    return
  }
  if (isPanelResizing()) {
    queuedSpeculativeKind = null
    return
  }
  if (speculativeInFlightKind !== null) {
    queuedSpeculativeKind = kind
    return
  }
  queuedSpeculativeKind = null
  startEditorLoad(kind, true)
}

export function preloadEditorKind(kind: ReturnType<typeof getDocKind>): void {
  if (kind === 'unknown') return
  if (queuedSpeculativeKind === kind) {
    queuedSpeculativeKind = null
  }
  startEditorLoad(kind, false)
}

export function preloadEditorForPath(filePath: string | null | undefined): void {
  if (!filePath) return
  preloadEditorKind(getDocKind(filePath))
}

export function scheduleHoverEditorPreload(filePath: string, delayMs = 80): void {
  cancelHoverEditorPreload()
  const kind = getDocKind(filePath)
  if (kind === 'unknown' || loadedKinds.has(kind) || inFlightKinds.has(kind)) return
  if (shouldSkipSpeculativeHoverPreload(kind)) return
  if (isPanelResizing()) return
  hoverPreloadTimer = setTimeout(() => {
    hoverPreloadTimer = null
    if (
      loadedKinds.has(kind)
      || inFlightKinds.has(kind)
      || shouldSkipSpeculativeHoverPreload(kind)
      || isPanelResizing()
    ) {
      return
    }
    scheduleIdlePreload(() => {
      enqueueSpeculativePreload(kind)
    })
  }, delayMs)
}

export function cancelHoverEditorPreload(): void {
  if (hoverPreloadTimer !== null) {
    clearTimeout(hoverPreloadTimer)
    hoverPreloadTimer = null
  }
  cancelPendingIdlePreload()
  queuedSpeculativeKind = null
}
