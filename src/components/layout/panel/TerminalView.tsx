import { desktopApi } from '@/platform'
import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Plus, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/lib/i18n/runtime'
import { isWindowEffectivelyHidden, subscribeWindowOccluded } from '@/lib/window-events'
import type { TerminalEvent } from '@/types/desktop-api'
import type { IDisposable, Terminal as XTermTerminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'

export const TERMINAL_KILL_ACTIVE_EVENT = 'wae:terminal-kill-active'
export const TERMINAL_BACKGROUND_COLOR = '#1e1e1e'
export const TERMINAL_HIDDEN_BUFFER_MAX_CHARS = 512 * 1024

export type TerminalRendererTier = 'webgl' | 'canvas' | 'dom'

export interface TerminalBlinkState {
  active: boolean
  isActiveSession: boolean
  windowFocused: boolean
  documentHidden: boolean
  prefersReducedMotion: boolean
}

export function isTerminalSessionVisible(state: {
  active: boolean
  isActiveSession: boolean
  documentHidden: boolean
}): boolean {
  return state.active && state.isActiveSession && !state.documentHidden
}

export function computeTerminalShouldBlink(state: TerminalBlinkState): boolean {
  return (
    state.active
    && state.isActiveSession
    && state.windowFocused
    && !state.documentHidden
    && !state.prefersReducedMotion
  )
}

function advancePastIncompleteAnsi(text: string, cut: number): number {
  const searchStart = Math.max(0, cut - 64)
  const escIdx = text.lastIndexOf('\u001b', cut - 1)
  if (escIdx < searchStart) return cut

  // Bare ESC right before cut
  if (escIdx === cut - 1) {
    const next = text.charCodeAt(cut)
    if (next === 0x5b) {
      // CSI: ESC [ params intermediate final
      let i = cut + 1
      while (i < text.length && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x3f) i += 1
      while (i < text.length && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x2f) i += 1
      if (i < text.length && text.charCodeAt(i) >= 0x40 && text.charCodeAt(i) <= 0x7e) return i + 1
      return i
    }
    if (next === 0x5d) {
      // OSC: ESC ] ... (BEL | ESC \)
      let i = cut + 1
      while (i < text.length) {
        const ch = text.charCodeAt(i)
        if (ch === 0x07) return i + 1
        if (ch === 0x1b && i + 1 < text.length && text.charCodeAt(i + 1) === 0x5c) return i + 2
        i += 1
      }
      return i
    }
    return Math.min(text.length, cut + 1)
  }

  const introducer = text.charCodeAt(escIdx + 1)
  if (introducer === 0x5b) {
    // CSI sequence starting at escIdx
    let i = escIdx + 2
    while (i < text.length && text.charCodeAt(i) >= 0x30 && text.charCodeAt(i) <= 0x3f) i += 1
    while (i < text.length && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x2f) i += 1
    if (i < text.length && text.charCodeAt(i) >= 0x40 && text.charCodeAt(i) <= 0x7e) {
      const end = i + 1
      return end > cut ? end : cut
    }
    return Math.max(cut, i)
  }
  if (introducer === 0x5d) {
    // OSC sequence starting at escIdx
    let i = escIdx + 2
    while (i < text.length) {
      const ch = text.charCodeAt(i)
      if (ch === 0x07) {
        const end = i + 1
        return end > cut ? end : cut
      }
      if (ch === 0x1b && i + 1 < text.length && text.charCodeAt(i + 1) === 0x5c) {
        const end = i + 2
        return end > cut ? end : cut
      }
      i += 1
    }
    return Math.max(cut, i)
  }
  return cut
}

function findSafeTrimOffset(text: string, minCut: number): number {
  if (minCut <= 0) return 0
  if (minCut >= text.length) return text.length

  // Prefer cutting at a newline boundary when a trailing line/prompt remains.
  const newlineIndex = text.indexOf('\n', minCut)
  if (newlineIndex !== -1 && newlineIndex + 1 < text.length) {
    return newlineIndex + 1
  }

  let cut = advancePastIncompleteAnsi(text, minCut)
  // Avoid splitting a UTF-16 surrogate pair (multi-byte UTF-8 codepoint > U+FFFF).
  if (cut < text.length) {
    const code = text.charCodeAt(cut)
    if (code >= 0xdc00 && code <= 0xdfff) {
      cut += 1
    }
  }
  return Math.min(cut, text.length)
}

export class TerminalOutputBuffer {
  private chunks: string[] = []
  private totalChars = 0
  private didTruncate = false

  constructor(private readonly maxChars = TERMINAL_HIDDEN_BUFFER_MAX_CHARS) {}

  get size(): number {
    return this.totalChars
  }

  get isEmpty(): boolean {
    return this.chunks.length === 0
  }

  get truncated(): boolean {
    return this.didTruncate
  }

  enqueue(text: string): void {
    if (!text) return
    this.chunks.push(text)
    this.totalChars += text.length
    if (this.totalChars <= this.maxChars) return

    this.didTruncate = true
    while (
      this.chunks.length > 1
      && this.totalChars - this.chunks[0].length >= this.maxChars
    ) {
      this.totalChars -= this.chunks.shift()!.length
    }

    if (this.totalChars > this.maxChars && this.chunks.length > 0) {
      const excess = this.totalChars - this.maxChars
      const first = this.chunks[0]
      const safeCut = findSafeTrimOffset(first, excess)
      if (safeCut >= first.length && this.chunks.length > 1) {
        this.totalChars -= this.chunks.shift()!.length
      } else if (safeCut > 0 && safeCut < first.length) {
        this.chunks[0] = first.slice(safeCut)
        this.totalChars -= safeCut
      } else if (safeCut >= first.length) {
        // Single oversized chunk where ANSI/newline scan reached the end:
        // preserve the tail (e.g. prompt) without splitting surrogate pairs.
        let fallbackCut = Math.max(0, first.length - this.maxChars)
        if (fallbackCut < first.length) {
          const code = first.charCodeAt(fallbackCut)
          if (code >= 0xdc00 && code <= 0xdfff) fallbackCut += 1
        }
        this.chunks[0] = first.slice(fallbackCut)
        this.totalChars = this.chunks[0].length
      }
    }
  }

  flush(): string {
    if (this.chunks.length === 0) return ''
    const combined = this.chunks.join('')
    const prefix = this.didTruncate ? '\u001b[0m' : ''
    this.clear()
    return `${prefix}${combined}`
  }

  clear(): void {
    this.chunks.length = 0
    this.totalChars = 0
    this.didTruncate = false
  }
}

interface TerminalSessionView {
  id: string
  ordinal: number
  cwd: string
  status: 'starting' | 'running' | 'exited' | 'error'
}

const TERMINAL_STATUS_DOT_CLASS: Record<TerminalSessionView['status'], string> = {
  running: 'bg-emerald-400',
  starting: 'bg-amber-400',
  exited: 'bg-zinc-500',
  error: 'bg-zinc-500',
}

const TERMINAL_RESIZE_SETTLE_MS = 80

interface TerminalRuntime {
  terminal: XTermTerminal
  fitAddon: FitAddon
  resizeObserver: ResizeObserver
  disposables: IDisposable[]
  resizeFrameId: number | null
  resizeSettleTimer: ReturnType<typeof setTimeout> | null
  lastSentCols: number | null
  lastSentRows: number | null
  pendingOutput: TerminalOutputBuffer
  rendererAddon: IDisposable | null
  rendererDisposables: IDisposable[]
  rendererTier: TerminalRendererTier
  rendererSyncSeq: number
  rendererLoading: boolean
  webglFailed: boolean
  canvasFailed: boolean
  host: HTMLDivElement
}

function setHostDataset(
  host: HTMLDivElement | undefined,
  key: 'terminalRenderer' | 'terminalCursorBlink',
  value: string,
): void {
  if (host && host.dataset) {
    host.dataset[key] = value
  }
}

function applyCursorBlink(
  runtime: TerminalRuntime,
  host: HTMLDivElement | undefined,
  shouldBlink: boolean,
): void {
  if (runtime.terminal.options && runtime.terminal.options.cursorBlink !== shouldBlink) {
    runtime.terminal.options.cursorBlink = shouldBlink
  }
  setHostDataset(host, 'terminalCursorBlink', String(shouldBlink))
}

function disposeRuntimeRenderer(runtime: TerminalRuntime, host?: HTMLDivElement): void {
  runtime.rendererSyncSeq += 1
  runtime.rendererLoading = false
  for (const disposable of runtime.rendererDisposables.splice(0)) {
    try {
      disposable.dispose()
    } catch {
      // Ignore cleanup errors from lost renderer contexts.
    }
  }
  if (runtime.rendererAddon) {
    const addon = runtime.rendererAddon
    runtime.rendererAddon = null
    try {
      addon.dispose()
    } catch {
      // Ignore cleanup errors when WebGL/Canvas context was already lost.
    }
  }
  runtime.rendererTier = 'dom'
  setHostDataset(host ?? runtime.host, 'terminalRenderer', 'dom')
}

function disposeTerminalRuntime(runtime: TerminalRuntime): void {
  if (runtime.resizeFrameId !== null) {
    cancelAnimationFrame(runtime.resizeFrameId)
    runtime.resizeFrameId = null
  }
  if (runtime.resizeSettleTimer !== null) {
    clearTimeout(runtime.resizeSettleTimer)
    runtime.resizeSettleTimer = null
  }
  disposeRuntimeRenderer(runtime)
  runtime.pendingOutput.clear()
  runtime.resizeObserver.disconnect()
  for (const disposable of runtime.disposables) {
    disposable.dispose()
  }
  delete (runtime.host as HTMLDivElement & { __waeTerminalReadState?: unknown }).__waeTerminalReadState
  runtime.terminal.dispose()
}

function isPanelDragResizing(): boolean {
  return typeof document !== 'undefined' && document.querySelector('[data-panel-resizing="true"]') !== null
}

function readWindowFocused(): boolean {
  if (typeof document === 'undefined' || typeof document.hasFocus !== 'function') return true
  return document.hasFocus()
}

function readDocumentHidden(): boolean {
  const docHidden = typeof document !== 'undefined' && Boolean(document.hidden)
  return docHidden || isWindowEffectivelyHidden()
}

function readPrefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return Boolean(window.matchMedia('(prefers-reduced-motion: reduce)').matches)
}

function fitAndSyncTerminal(
  session: { id: string },
  runtime: TerminalRuntime,
  host: HTMLDivElement | undefined,
): void {
  if (!host || !host.isConnected || host.clientWidth === 0 || host.clientHeight === 0) return
  runtime.fitAddon.fit()
  const { cols, rows } = runtime.terminal
  if (cols <= 0 || rows <= 0) return
  if (cols === runtime.lastSentCols && rows === runtime.lastSentRows) return
  runtime.lastSentCols = cols
  runtime.lastSentRows = rows
  void desktopApi.process.terminalResize(session.id, cols, rows)
    .catch(() => undefined)
}

let webglAddonLoader: Promise<typeof import('@xterm/addon-webgl').WebglAddon | null> | null = null
let canvasAddonLoader: Promise<typeof import('@xterm/addon-canvas').CanvasAddon | null> | null = null

function loadWebglAddon() {
  webglAddonLoader ??= import('@xterm/addon-webgl')
    .then((mod) => mod.WebglAddon)
    .catch(() => null)
  return webglAddonLoader
}

function loadCanvasAddon() {
  canvasAddonLoader ??= import('@xterm/addon-canvas')
    .then((mod) => mod.CanvasAddon)
    .catch(() => null)
  return canvasAddonLoader
}

let terminalDependencies: Promise<{
  Terminal: typeof import('@xterm/xterm').Terminal
  FitAddon: typeof import('@xterm/addon-fit').FitAddon
  loadWebglAddon: typeof loadWebglAddon
  loadCanvasAddon: typeof loadCanvasAddon
}> | null = null

function loadTerminalDependencies() {
  terminalDependencies ??= Promise.all([
    import('@xterm/xterm'),
    import('@xterm/addon-fit'),
    import('@xterm/xterm/css/xterm.css'),
  ]).then(([xterm, fit]) => ({
    Terminal: xterm.Terminal,
    FitAddon: fit.FitAddon,
    loadWebglAddon,
    loadCanvasAddon,
  }))
    .catch((error) => {
      terminalDependencies = null
      throw error
    })
  return terminalDependencies
}

function attachReadStateInspector(host: HTMLDivElement, runtime: TerminalRuntime): void {
  if (typeof Object.defineProperty !== 'function') return
  try {
    Object.defineProperty(host, '__waeTerminalReadState', {
      configurable: true,
      enumerable: false,
      value: () => {
        const buffer = runtime.terminal.buffer?.active
        const lines: string[] = []
        if (buffer) {
          for (let y = 0; y < buffer.length; y += 1) {
            const line = buffer.getLine(y)
            if (line) {
              lines.push(line.translateToString(true))
            }
          }
        }
        const findCellColor = (needle: string) => {
          if (!buffer || !needle) {
            return null
          }
          for (let y = 0; y < buffer.length; y += 1) {
            const line = buffer.getLine(y)
            if (!line) {
              continue
            }
            const text = line.translateToString(false)
            const idx = text.indexOf(needle)
            if (idx === -1) {
              continue
            }
            const cell = line.getCell(idx)
            if (!cell) {
              continue
            }
            return {
              fgColor: cell.getFgColor(),
              isFgDefault: cell.isFgDefault(),
              isFgPalette: cell.isFgPalette(),
              isFgRGB: cell.isFgRGB(),
            }
          }
          return null
        }
        return {
          cursorBlink: Boolean(runtime.terminal.options?.cursorBlink),
          background: runtime.terminal.options?.theme?.background ?? null,
          renderer: runtime.rendererTier,
          bufferedChars: runtime.pendingOutput.size,
          lines,
          text: lines.join('\n'),
          findCellColor,
        }
      },
    })
  } catch {
    // Non-extensible mock hosts can skip inspector attachment.
  }
}

export function TerminalView({ active }: { active: boolean }) {
  const { t } = useTranslation()
  const [sessions, setSessions] = useState<TerminalSessionView[]>([])
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [windowFocused, setWindowFocused] = useState<boolean>(readWindowFocused)
  const [documentHidden, setDocumentHidden] = useState<boolean>(readDocumentHidden)
  const [prefersReducedMotion, setPrefersReducedMotion] = useState<boolean>(readPrefersReducedMotion)
  const activeRef = useRef(active)
  const sessionsRef = useRef(sessions)
  const activeSessionIdRef = useRef(activeSessionId)
  const windowFocusedRef = useRef(windowFocused)
  const documentHiddenRef = useRef(documentHidden)
  const prefersReducedMotionRef = useRef(prefersReducedMotion)
  const runtimesRef = useRef(new Map<string, TerminalRuntime>())
  const hostsRef = useRef(new Map<string, HTMLDivElement>())
  const tabButtonRefs = useRef(new Map<string, HTMLButtonElement>())
  const newTerminalButtonRef = useRef<HTMLButtonElement | null>(null)
  const preserveTablistFocusRef = useRef(false)
  const pendingFocusTargetRef = useRef<{ type: 'tab'; sessionId: string } | { type: 'new-terminal' } | null>(null)
  const initializingRef = useRef(new Set<string>())
  const closedSessionIdsRef = useRef(new Set<string>())
  const initializedRef = useRef(false)
  const nextOrdinalRef = useRef(1)

  activeRef.current = active
  sessionsRef.current = sessions
  activeSessionIdRef.current = activeSessionId
  windowFocusedRef.current = windowFocused
  documentHiddenRef.current = documentHidden
  prefersReducedMotionRef.current = prefersReducedMotion

  const disposeRuntime = useCallback((sessionId: string) => {
    const runtime = runtimesRef.current.get(sessionId)
    if (!runtime) return
    disposeTerminalRuntime(runtime)
    runtimesRef.current.delete(sessionId)
  }, [])

  const flushPendingOutput = useCallback((sessionId: string, runtime?: TerminalRuntime) => {
    const target = runtime ?? runtimesRef.current.get(sessionId)
    if (!target || target.pendingOutput.isEmpty) return
    const buffered = target.pendingOutput.flush()
    if (buffered) {
      target.terminal.write(buffered)
    }
  }, [])

  const syncRendererForSession = useCallback((sessionId: string, runtime: TerminalRuntime) => {
    const isVisible = isTerminalSessionVisible({
      active: activeRef.current,
      isActiveSession: activeSessionIdRef.current === sessionId,
      documentHidden: documentHiddenRef.current,
    })
    const host = hostsRef.current.get(sessionId) ?? runtime.host

    if (!isVisible) {
      disposeRuntimeRenderer(runtime, host)
      return
    }

    // Release any other session's renderer first so at most one WebGL context
    // is active across all mounted terminal sessions.
    for (const [otherId, otherRuntime] of runtimesRef.current.entries()) {
      if (otherId !== sessionId && otherRuntime.rendererAddon) {
        disposeRuntimeRenderer(otherRuntime, hostsRef.current.get(otherId))
      }
    }

    if (runtime.rendererTier === 'webgl') return
    if (runtime.webglFailed && runtime.rendererTier === 'canvas') return
    if (runtime.webglFailed && runtime.canvasFailed) {
      setHostDataset(host, 'terminalRenderer', 'dom')
      return
    }
    if (runtime.rendererLoading) return

    const syncSeq = ++runtime.rendererSyncSeq
    runtime.rendererLoading = true
    void (async () => {
      const canAttach = () => (
        !closedSessionIdsRef.current.has(sessionId)
        && runtimesRef.current.get(sessionId) === runtime
        && runtime.rendererSyncSeq === syncSeq
        && isTerminalSessionVisible({
          active: activeRef.current,
          isActiveSession: activeSessionIdRef.current === sessionId,
          documentHidden: documentHiddenRef.current,
        })
      )

      try {
        if (!runtime.webglFailed) {
          const WebglAddon = await loadWebglAddon()
          if (!canAttach()) return
          if (WebglAddon) {
            let addon: InstanceType<typeof WebglAddon> | null = null
            let lossDisposable: IDisposable | null = null
            try {
              addon = new WebglAddon()
              lossDisposable = addon.onContextLoss(() => {
                if (
                  closedSessionIdsRef.current.has(sessionId)
                  || runtimesRef.current.get(sessionId) !== runtime
                  || runtime.rendererAddon !== addon
                ) return
                runtime.webglFailed = true
                disposeRuntimeRenderer(runtime, hostsRef.current.get(sessionId))
                syncRendererForSession(sessionId, runtime)
              })
              runtime.terminal.loadAddon(addon)
              runtime.rendererAddon = addon
              runtime.rendererDisposables = lossDisposable ? [lossDisposable] : []
              runtime.rendererTier = 'webgl'
              setHostDataset(hostsRef.current.get(sessionId) ?? runtime.host, 'terminalRenderer', 'webgl')
              return
            } catch {
              try {
                lossDisposable?.dispose()
              } catch {
                // Ignore listener cleanup errors.
              }
              try {
                addon?.dispose()
              } catch {
                // Ignore addon cleanup errors.
              }
              runtime.webglFailed = true
            }
          } else {
            runtime.webglFailed = true
          }
        }

        if (!canAttach()) return
        if (!runtime.canvasFailed) {
          const CanvasAddon = await loadCanvasAddon()
          if (!canAttach()) return
          if (CanvasAddon) {
            let addon: InstanceType<typeof CanvasAddon> | null = null
            try {
              addon = new CanvasAddon()
              runtime.terminal.loadAddon(addon)
              runtime.rendererAddon = addon
              runtime.rendererDisposables = []
              runtime.rendererTier = 'canvas'
              setHostDataset(hostsRef.current.get(sessionId) ?? runtime.host, 'terminalRenderer', 'canvas')
              return
            } catch {
              try {
                addon?.dispose()
              } catch {
                // Ignore addon cleanup errors.
              }
              runtime.canvasFailed = true
            }
          } else {
            runtime.canvasFailed = true
          }
        }

        if (!canAttach()) return
        runtime.rendererTier = 'dom'
        setHostDataset(hostsRef.current.get(sessionId) ?? runtime.host, 'terminalRenderer', 'dom')
      } finally {
        if (runtime.rendererSyncSeq === syncSeq) {
          runtime.rendererLoading = false
        }
      }
    })()
  }, [])

  const closeSession = useCallback((sessionId: string, options?: { restoreTablistFocus?: boolean }) => {
    if (initializingRef.current.has(sessionId)) closedSessionIdsRef.current.add(sessionId)
    void desktopApi.process.terminalKill(sessionId).catch((error) => {
      console.error('[terminal] Failed to terminate PTY session', error)
    })
    disposeRuntime(sessionId)
    const current = sessionsRef.current
    const index = current.findIndex((session) => session.id === sessionId)
    const next = current.filter((session) => session.id !== sessionId)
    const wasActive = activeSessionIdRef.current === sessionId
    const nextActive = wasActive
      ? (next[Math.min(Math.max(index, 0), Math.max(0, next.length - 1))]?.id ?? null)
      : (activeSessionIdRef.current && next.some((session) => session.id === activeSessionIdRef.current)
        ? activeSessionIdRef.current
        : (next[0]?.id ?? null))
    if (options?.restoreTablistFocus) {
      if (nextActive) {
        preserveTablistFocusRef.current = true
        pendingFocusTargetRef.current = { type: 'tab', sessionId: nextActive }
      } else {
        preserveTablistFocusRef.current = false
        pendingFocusTargetRef.current = { type: 'new-terminal' }
      }
    } else {
      preserveTablistFocusRef.current = false
      pendingFocusTargetRef.current = null
    }
    sessionsRef.current = next
    setSessions(next)
    if (wasActive) {
      activeSessionIdRef.current = nextActive
      setActiveSessionId(nextActive)
    }
  }, [disposeRuntime])

  const createSession = useCallback(() => {
    if (sessionsRef.current.length >= 4) return
    preserveTablistFocusRef.current = false
    pendingFocusTargetRef.current = null
    const session: TerminalSessionView = {
      id: crypto.randomUUID(),
      ordinal: nextOrdinalRef.current++,
      cwd: '',
      status: 'starting',
    }
    initializedRef.current = true
    sessionsRef.current = [...sessionsRef.current, session]
    setSessions((current) => [...current, session])
    setActiveSessionId(session.id)
  }, [])

  const handleTabKeyDown = useCallback((
    event: ReactKeyboardEvent<HTMLButtonElement>,
    sessionId: string,
    index: number,
  ) => {
    const currentSessions = sessionsRef.current
    if (currentSessions.length === 0) return

    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      preserveTablistFocusRef.current = false
      pendingFocusTargetRef.current = null
      activeSessionIdRef.current = sessionId
      setActiveSessionId(sessionId)
      runtimesRef.current.get(sessionId)?.terminal.focus()
      return
    }

    let nextIndex: number | null = null
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % currentSessions.length
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + currentSessions.length) % currentSessions.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = currentSessions.length - 1

    if (nextIndex === null) return
    event.preventDefault()
    const nextSession = currentSessions[nextIndex]
    if (!nextSession) return
    pendingFocusTargetRef.current = null
    if (nextSession.id !== activeSessionIdRef.current) {
      preserveTablistFocusRef.current = true
      activeSessionIdRef.current = nextSession.id
      setActiveSessionId(nextSession.id)
    }
    tabButtonRefs.current.get(nextSession.id)?.focus()
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const handleFocus = () => {
      windowFocusedRef.current = true
      setWindowFocused(true)
    }
    const handleBlur = () => {
      windowFocusedRef.current = false
      setWindowFocused(false)
    }
    window.addEventListener('focus', handleFocus)
    window.addEventListener('blur', handleBlur)

    const handleVisibilityChange = () => {
      const hidden = readDocumentHidden()
      documentHiddenRef.current = hidden
      setDocumentHidden(hidden)
    }
    const hasDocListener = typeof document !== 'undefined' && typeof document.addEventListener === 'function'
    if (hasDocListener) {
      document.addEventListener('visibilitychange', handleVisibilityChange)
    }
    const unsubscribeWindowOccluded = subscribeWindowOccluded(() => {
      handleVisibilityChange()
    })

    let mediaQuery: MediaQueryList | null = null
    const handleMotionChange = (event: MediaQueryListEvent) => {
      const reduced = Boolean(event.matches)
      prefersReducedMotionRef.current = reduced
      setPrefersReducedMotion(reduced)
    }
    if (typeof window.matchMedia === 'function') {
      mediaQuery = window.matchMedia('(prefers-reduced-motion: reduce)')
      if (typeof mediaQuery.addEventListener === 'function') {
        mediaQuery.addEventListener('change', handleMotionChange)
      } else if (typeof mediaQuery.addListener === 'function') {
        mediaQuery.addListener(handleMotionChange)
      }
    }

    return () => {
      window.removeEventListener('focus', handleFocus)
      window.removeEventListener('blur', handleBlur)
      if (hasDocListener && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', handleVisibilityChange)
      }
      unsubscribeWindowOccluded()
      if (mediaQuery) {
        if (typeof mediaQuery.removeEventListener === 'function') {
          mediaQuery.removeEventListener('change', handleMotionChange)
        } else if (typeof mediaQuery.removeListener === 'function') {
          mediaQuery.removeListener(handleMotionChange)
        }
      }
    }
  }, [])

  useEffect(() => {
    if (active && !initializedRef.current) createSession()
  }, [active, createSession])

  useEffect(() => {
    for (const session of sessions) {
      if (
        session.status !== 'starting'
        || runtimesRef.current.has(session.id)
        || initializingRef.current.has(session.id)
      ) continue
      const host = hostsRef.current.get(session.id)
      if (!host) continue
      initializingRef.current.add(session.id)
      void (async () => {
        let unregisteredRuntime: TerminalRuntime | null = null
        try {
          const { Terminal, FitAddon } = await loadTerminalDependencies()
          if (closedSessionIdsRef.current.has(session.id)) return
          const currentHost = hostsRef.current.get(session.id)
          if (!currentHost || currentHost !== host) return
          const initialShouldBlink = computeTerminalShouldBlink({
            active: activeRef.current,
            isActiveSession: activeSessionIdRef.current === session.id,
            windowFocused: windowFocusedRef.current,
            documentHidden: documentHiddenRef.current,
            prefersReducedMotion: prefersReducedMotionRef.current,
          })
          const terminal = new Terminal({
            allowProposedApi: false,
            convertEol: false,
            cursorBlink: initialShouldBlink,
            fontFamily: 'Cascadia Mono, Consolas, monospace',
            fontSize: 12,
            scrollback: 5000,
            theme: {
              background: TERMINAL_BACKGROUND_COLOR,
              foreground: '#d4d4d4',
              cursor: '#d4d4d4',
              selectionBackground: '#264f78',
            },
          })
          const fitAddon = new FitAddon()
          const disposables: IDisposable[] = []
          let runtime: TerminalRuntime | null = null
          const scheduleResizeSettle = () => {
            if (!runtime) return
            const activeRuntime = runtime
            if (activeRuntime.resizeSettleTimer !== null) {
              clearTimeout(activeRuntime.resizeSettleTimer)
            }
            activeRuntime.resizeSettleTimer = setTimeout(() => {
              activeRuntime.resizeSettleTimer = null
              if (
                closedSessionIdsRef.current.has(session.id)
                || runtimesRef.current.get(session.id) !== activeRuntime
              ) return
              if (!host.isConnected || host.clientWidth === 0 || host.clientHeight === 0) return
              if (isPanelDragResizing()) {
                scheduleResizeSettle()
                return
              }
              fitAndSyncTerminal(session, activeRuntime, host)
            }, TERMINAL_RESIZE_SETTLE_MS)
          }
          const resizeObserver = new ResizeObserver(() => {
            if (!runtime) return
            const activeRuntime = runtime
            if (!host.isConnected || host.clientWidth === 0 || host.clientHeight === 0) return
            if (activeRuntime.resizeSettleTimer !== null) {
              clearTimeout(activeRuntime.resizeSettleTimer)
              activeRuntime.resizeSettleTimer = null
            }
            if (activeRuntime.resizeFrameId !== null) return
            activeRuntime.resizeFrameId = requestAnimationFrame(() => {
              activeRuntime.resizeFrameId = null
              if (
                closedSessionIdsRef.current.has(session.id)
                || runtimesRef.current.get(session.id) !== activeRuntime
              ) return
              if (!host.isConnected || host.clientWidth === 0 || host.clientHeight === 0) return
              scheduleResizeSettle()
            })
          })
          runtime = {
            terminal,
            fitAddon,
            resizeObserver,
            disposables,
            resizeFrameId: null,
            resizeSettleTimer: null,
            lastSentCols: null,
            lastSentRows: null,
            pendingOutput: new TerminalOutputBuffer(),
            rendererAddon: null,
            rendererDisposables: [],
            rendererTier: 'dom',
            rendererSyncSeq: 0,
            rendererLoading: false,
            webglFailed: false,
            canvasFailed: false,
            host,
          }
          unregisteredRuntime = runtime
          terminal.loadAddon(fitAddon)
          terminal.open(host)
          setHostDataset(host, 'terminalRenderer', 'dom')
          applyCursorBlink(runtime, host, initialShouldBlink)
          attachReadStateInspector(host, runtime)
          fitAddon.fit()
          resizeObserver.observe(host)
          disposables.push(terminal.onData((data) => {
            void desktopApi.process.terminalWrite(session.id, data).catch((error) => {
              terminal.write(`\r\n[${String(error)}]\r\n`)
            })
          }))
          if (closedSessionIdsRef.current.has(session.id) || hostsRef.current.get(session.id) !== host) return
          runtimesRef.current.set(session.id, unregisteredRuntime)
          unregisteredRuntime = null

          syncRendererForSession(session.id, runtime)

          const initialCols = terminal.cols
          const initialRows = terminal.rows
          if (initialCols > 0 && initialRows > 0) {
            runtime.lastSentCols = initialCols
            runtime.lastSentRows = initialRows
          }
          const result = await desktopApi.process.terminalStart(
            session.id,
            { cols: initialCols, rows: initialRows },
            (event: TerminalEvent) => {
              if (event.sessionId !== session.id) return
              if (closedSessionIdsRef.current.has(session.id)) return
              const currentRuntime = runtimesRef.current.get(session.id)
              if (currentRuntime?.terminal !== terminal) return
              if (event.type === 'output' && event.text) {
                const visible = isTerminalSessionVisible({
                  active: activeRef.current,
                  isActiveSession: activeSessionIdRef.current === session.id,
                  documentHidden: documentHiddenRef.current,
                })
                if (visible) {
                  if (!currentRuntime.pendingOutput.isEmpty) {
                    const buffered = currentRuntime.pendingOutput.flush()
                    terminal.write(`${buffered}${event.text}`)
                  } else {
                    terminal.write(event.text)
                  }
                } else {
                  currentRuntime.pendingOutput.enqueue(event.text)
                }
              }
              if (event.type === 'exit') {
                setSessions((current) => current.map((item) => item.id === session.id
                  ? { ...item, status: 'exited' }
                  : item))
              }
            },
          )
          if (closedSessionIdsRef.current.has(session.id) || hostsRef.current.get(session.id) !== host) {
            void desktopApi.process.terminalKill(session.id).catch(() => undefined)
            disposeRuntime(session.id)
            return
          }
          setSessions((current) => current.map((item) => {
            if (item.id !== session.id) {
              return item
            }
            if (item.status === 'starting') {
              return { ...item, cwd: result.cwd, status: 'running' }
            }
            return { ...item, cwd: result.cwd }
          }))
        } catch (error) {
          if (closedSessionIdsRef.current.has(session.id)) {
            disposeRuntime(session.id)
            return
          }
          console.error('[terminal] Failed to start PTY session', error)
          // terminalStart 失败时后端可能已插入 PTY session，前端 runtime 也已挂入
          // runtimesRef；这里与卸载/host 失效分支一致地 kill（忽略二次错误）并
          // dispose runtime，避免 PTY/listeners 残留。
          void desktopApi.process.terminalKill(session.id).catch(() => undefined)
          disposeRuntime(session.id)
          setSessions((current) => current.map((item) => item.id === session.id
            ? { ...item, status: 'error' }
            : item))
        } finally {
          if (unregisteredRuntime) {
            disposeTerminalRuntime(unregisteredRuntime)
          }
          initializingRef.current.delete(session.id)
          closedSessionIdsRef.current.delete(session.id)
        }
      })()
    }
  }, [sessions, disposeRuntime, syncRendererForSession])

  // Synchronize cursor blinking, hidden output flushing, and single-context
  // WebGL/Canvas renderer lifecycle across tab switches, panel toggles, window
  // focus/blur, document visibility, window occlusion, and reduced motion preference.
  useEffect(() => {
    for (const [sessionId, runtime] of runtimesRef.current.entries()) {
      const isActiveSession = sessionId === activeSessionId
      const host = hostsRef.current.get(sessionId) ?? runtime.host
      const shouldBlink = computeTerminalShouldBlink({
        active,
        isActiveSession,
        windowFocused,
        documentHidden,
        prefersReducedMotion,
      })
      applyCursorBlink(runtime, host, shouldBlink)

      const visible = isTerminalSessionVisible({
        active,
        isActiveSession,
        documentHidden,
      })
      if (!visible) {
        disposeRuntimeRenderer(runtime, host)
      }
    }

    if (active && !documentHidden && activeSessionId) {
      const activeRuntime = runtimesRef.current.get(activeSessionId)
      if (activeRuntime) {
        flushPendingOutput(activeSessionId, activeRuntime)
        syncRendererForSession(activeSessionId, activeRuntime)
      }
    }
  }, [
    active,
    activeSessionId,
    documentHidden,
    windowFocused,
    prefersReducedMotion,
    sessions,
    flushPendingOutput,
    syncRendererForSession,
  ])

  useEffect(() => {
    const target = pendingFocusTargetRef.current
    if (!target) {
      return
    }
    pendingFocusTargetRef.current = null
    if (target.type === 'tab') {
      tabButtonRefs.current.get(target.sessionId)?.focus()
    } else {
      newTerminalButtonRef.current?.focus()
    }
  }, [sessions, activeSessionId])

  useEffect(() => {
    if (!active || !activeSessionId) {
      preserveTablistFocusRef.current = false
      return
    }
    const runtime = runtimesRef.current.get(activeSessionId)
    if (!runtime) {
      return
    }
    const frame = requestAnimationFrame(() => {
      if (
        closedSessionIdsRef.current.has(activeSessionId)
        || activeSessionIdRef.current !== activeSessionId
        || runtimesRef.current.get(activeSessionId) !== runtime
      ) {
        return
      }
      fitAndSyncTerminal({ id: activeSessionId }, runtime, hostsRef.current.get(activeSessionId))
      if (preserveTablistFocusRef.current) {
        preserveTablistFocusRef.current = false
      } else {
        runtime.terminal.focus()
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [active, activeSessionId, sessions])

  useEffect(() => {
    const killActive = () => {
      const sessionId = activeSessionIdRef.current
      if (sessionId) {
        closeSession(sessionId)
      }
    }
    window.addEventListener(TERMINAL_KILL_ACTIVE_EVENT, killActive)
    return () => window.removeEventListener(TERMINAL_KILL_ACTIVE_EVENT, killActive)
  }, [closeSession])

  useEffect(() => () => {
    const sessionIds = new Set([
      ...sessionsRef.current.map((session) => session.id),
      ...initializingRef.current,
      ...runtimesRef.current.keys(),
    ])
    for (const sessionId of sessionIds) {
      if (initializingRef.current.has(sessionId)) {
        closedSessionIdsRef.current.add(sessionId)
      }
      void desktopApi.process.terminalKill(sessionId).catch(() => undefined)
      disposeRuntime(sessionId)
    }
  }, [disposeRuntime])

  const hasActiveSession = sessions.some((session) => session.id === activeSessionId)

  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-[#1e1e1e] text-[#d4d4d4]"
      data-testid="terminal-view"
    >
      <div className="flex h-7 shrink-0 items-center border-b border-white/10 bg-[#181818] px-1">
        <div
          role="tablist"
          aria-label={t('bottomPanel.terminalSessions')}
          className="flex min-w-0 flex-1 items-center overflow-x-auto"
        >
          {sessions.map((session, index) => {
            const isActive = activeSessionId === session.id
            const tabId = `terminal-tab-${session.id}`
            const panelId = `terminal-tabpanel-${session.id}`
            return (
              <div
                key={session.id}
                role="presentation"
                className={`flex h-7 shrink-0 items-center border-r border-white/10 ${isActive ? 'bg-[#1e1e1e]' : 'bg-[#181818]'}`}
                data-testid={`terminal-tab-${session.ordinal}`}
                data-terminal-status={session.status}
              >
                <button
                  ref={(element) => {
                    if (element) tabButtonRefs.current.set(session.id, element)
                    else tabButtonRefs.current.delete(session.id)
                  }}
                  id={tabId}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  aria-controls={panelId}
                  tabIndex={isActive || (!hasActiveSession && index === 0) ? 0 : -1}
                  className="flex h-full min-w-0 items-center gap-2 px-2 text-[11px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  onClick={() => {
                    preserveTablistFocusRef.current = false
                    pendingFocusTargetRef.current = null
                    setActiveSessionId(session.id)
                  }}
                  onKeyDown={(event) => handleTabKeyDown(event, session.id, index)}
                  title={session.cwd || `${t('bottomPanel.terminal')} ${session.ordinal}`}
                >
                  <span
                    aria-hidden="true"
                    className={`h-1.5 w-1.5 shrink-0 rounded-full ${TERMINAL_STATUS_DOT_CLASS[session.status]}`}
                  />
                  <span className="max-w-28 truncate">{t('bottomPanel.terminal')} {session.ordinal}</span>
                </button>
                <button
                  type="button"
                  className="mr-1 grid h-5 w-5 place-items-center rounded-sm text-zinc-400 hover:bg-white/10 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={(event) => closeSession(session.id, { restoreTablistFocus: event?.detail === 0 })}
                  aria-label={`${t('bottomPanel.killTerminal')} ${session.ordinal}`}
                  data-testid={`terminal-close-${session.ordinal}`}
                >
                  <X aria-hidden="true" className="h-3 w-3" />
                </button>
              </div>
            )
          })}
        </div>
        <Button
          ref={newTerminalButtonRef}
          type="button"
          variant="ghost"
          size="icon"
          className="h-6 w-6 shrink-0 text-zinc-300 hover:bg-white/10 hover:text-white"
          onClick={createSession}
          disabled={sessions.length >= 4}
          aria-label={t('bottomPanel.newTerminal')}
          data-testid="terminal-new"
        >
          <Plus aria-hidden="true" className="h-3.5 w-3.5" />
        </Button>
      </div>
      <div className="relative min-h-0 flex-1">
        {sessions.map((session) => (
          <div
            key={session.id}
            ref={(element) => {
              if (element) hostsRef.current.set(session.id, element)
              else hostsRef.current.delete(session.id)
            }}
            id={`terminal-tabpanel-${session.id}`}
            role="tabpanel"
            aria-labelledby={`terminal-tab-${session.id}`}
            hidden={activeSessionId !== session.id}
            className={`absolute inset-0 px-2 py-1 ${activeSessionId === session.id ? 'block' : 'hidden'}`}
            data-terminal-session-id={session.id}
            data-terminal-ordinal={session.ordinal}
          />
        ))}
      </div>
    </div>
  )
}
