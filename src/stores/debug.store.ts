import { create } from 'zustand'
import { t } from '@/lib/i18n/translate'
import type { TranslationKey } from '@/lib/i18n/types'
import type {
  DebugEvent,
  DebugFrame,
  DebugStartResult,
  DebugStatus,
  DebugVariable,
} from '@/types/code'

export const BREAKPOINT_STORAGE_KEY = 'officeagentic-code-breakpoints'

export interface DebugConsoleLine {
  id: string
  kind: 'out' | 'err' | 'eval' | 'system'
  text: string
}

type BreakpointMap = Record<string, number[]>

function loadBreakpoints(): BreakpointMap {
  try {
    const raw = localStorage.getItem(BREAKPOINT_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as BreakpointMap
    const result: BreakpointMap = {}
    for (const [file, lines] of Object.entries(parsed)) {
      const normalized = (Array.isArray(lines) ? lines : [])
        .filter((line): line is number => Number.isInteger(line) && line > 0)
        .sort((a, b) => a - b)
      if (normalized.length > 0) result[file] = normalized
    }
    return result
  } catch {
    return {}
  }
}

function persistBreakpoints(breakpoints: BreakpointMap): void {
  try {
    localStorage.setItem(BREAKPOINT_STORAGE_KEY, JSON.stringify(breakpoints))
  } catch {
    // ignore
  }
}

const MAX_CONSOLE_LINES = 2000

let consoleId = 0

type ScheduledFlush =
  | { kind: 'raf'; id: number }
  | { kind: 'microtask'; token: number }
  | { kind: 'timeout'; id: ReturnType<typeof setTimeout> }

let pendingOutputLines: DebugConsoleLine[] = []
let pendingOutputSessionId: string | null = null
let scheduledFlush: ScheduledFlush | null = null
let microtaskToken = 0

function appendLinesCapped(
  existing: DebugConsoleLine[],
  incoming: DebugConsoleLine[],
): DebugConsoleLine[] {
  if (incoming.length === 0) return existing
  if (incoming.length >= MAX_CONSOLE_LINES) {
    return incoming.slice(-MAX_CONSOLE_LINES)
  }
  const total = existing.length + incoming.length
  if (total <= MAX_CONSOLE_LINES) {
    return existing.length === 0 ? incoming.slice() : existing.concat(incoming)
  }
  return existing.slice(total - MAX_CONSOLE_LINES).concat(incoming)
}

function cancelScheduledOutputFlush(): void {
  if (!scheduledFlush) return
  if (scheduledFlush.kind === 'raf' && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(scheduledFlush.id)
  } else if (scheduledFlush.kind === 'timeout') {
    clearTimeout(scheduledFlush.id)
  } else if (scheduledFlush.kind === 'microtask') {
    microtaskToken += 1
  }
  scheduledFlush = null
}

function discardPendingOutput(): void {
  cancelScheduledOutputFlush()
  pendingOutputLines = []
  pendingOutputSessionId = null
}

function takePendingOutputForSession(currentSessionId: string | null): DebugConsoleLine[] {
  cancelScheduledOutputFlush()
  if (pendingOutputLines.length === 0) {
    pendingOutputSessionId = null
    return []
  }
  if (pendingOutputSessionId !== null && pendingOutputSessionId !== currentSessionId) {
    pendingOutputLines = []
    pendingOutputSessionId = null
    return []
  }
  const batch = pendingOutputLines
  pendingOutputLines = []
  pendingOutputSessionId = null
  return batch
}

function flushPendingOutput(): void {
  const batch = takePendingOutputForSession(useDebugStore.getState().sessionId)
  if (batch.length === 0) return
  useDebugStore.setState((state) => ({
    consoleLines: appendLinesCapped(state.consoleLines, batch),
  }))
}

function scheduleOutputFlush(): void {
  if (scheduledFlush) return
  if (typeof requestAnimationFrame === 'function') {
    const id = requestAnimationFrame(() => {
      scheduledFlush = null
      flushPendingOutput()
    })
    scheduledFlush = { kind: 'raf', id }
    return
  }
  if (typeof queueMicrotask === 'function') {
    microtaskToken += 1
    const token = microtaskToken
    scheduledFlush = { kind: 'microtask', token }
    queueMicrotask(() => {
      if (scheduledFlush?.kind !== 'microtask' || scheduledFlush.token !== token) return
      scheduledFlush = null
      flushPendingOutput()
    })
    return
  }
  const id = setTimeout(() => {
    scheduledFlush = null
    flushPendingOutput()
  }, 0)
  scheduledFlush = { kind: 'timeout', id }
}

function enqueueOutputLine(sessionId: string, line: Omit<DebugConsoleLine, 'id'>): void {
  if (pendingOutputSessionId !== null && pendingOutputSessionId !== sessionId) {
    discardPendingOutput()
  }
  pendingOutputSessionId = sessionId
  consoleId += 1
  pendingOutputLines.push({ ...line, id: `c${consoleId}` })
  if (pendingOutputLines.length > MAX_CONSOLE_LINES * 2) {
    pendingOutputLines = pendingOutputLines.slice(-MAX_CONSOLE_LINES)
  }
  scheduleOutputFlush()
}

interface DebugState {
  sessionId: string | null
  pendingStartId: string | null
  status: DebugStatus
  kind: 'node' | 'python' | null
  sessionFile: string | null
  /** 当前暂停执行所在文件（用于行高亮） */
  currentFile: string | null
  currentLine: number | null
  frames: DebugFrame[]
  variables: DebugVariable[]
  breakpoints: BreakpointMap
  consoleLines: DebugConsoleLine[]
  statusMessage: string

  toggleBreakpoint: (file: string, line: number) => void
  clearBreakpoints: (file: string) => void
  beginSession: (sessionId: string, file: string) => boolean
  finishStarting: (sessionId: string, result: DebugStartResult) => boolean
  setStatus: (status: DebugStatus, message?: string) => void
  setPaused: (frames: DebugFrame[], variables: DebugVariable[]) => void
  setResumed: () => void
  endSession: (message?: string) => void
  addConsoleLine: (line: Omit<DebugConsoleLine, 'id'>) => void
  clearConsole: () => void
}

export const useDebugStore = create<DebugState>((set, get) => ({
  sessionId: null,
  pendingStartId: null,
  status: 'idle',
  kind: null,
  sessionFile: null,
  currentFile: null,
  currentLine: null,
  frames: [],
  variables: [],
  breakpoints: loadBreakpoints(),
  consoleLines: [],
  statusMessage: '',

  toggleBreakpoint: (file, line) => {
    const breakpoints = { ...get().breakpoints }
    const lines = [...(breakpoints[file] ?? [])]
    const index = lines.indexOf(line)
    if (index >= 0) {
      lines.splice(index, 1)
    } else {
      lines.push(line)
      lines.sort((a, b) => a - b)
    }
    if (lines.length === 0) delete breakpoints[file]
    else breakpoints[file] = lines
    persistBreakpoints(breakpoints)
    set({ breakpoints })
  },

  clearBreakpoints: (file) => {
    const breakpoints = { ...get().breakpoints }
    if (breakpoints[file]) {
      delete breakpoints[file]
      persistBreakpoints(breakpoints)
      set({ breakpoints })
    }
  },

  beginSession: (sessionId, file) => {
    if (get().status !== 'idle' || get().pendingStartId) return false
    discardPendingOutput()
    consoleId += 1
    set({
      status: 'starting',
      sessionId,
      pendingStartId: sessionId,
      kind: null,
      sessionFile: file,
      currentFile: null,
      currentLine: null,
      frames: [],
      variables: [],
      statusMessage: '',
      consoleLines: [],
    })
    return true
  },

  finishStarting: (sessionId, result) => {
    const current = get()
    if (current.pendingStartId !== sessionId) return false
    set({ pendingStartId: null })
    if (current.sessionId !== sessionId) return false
    if (!result.ok) {
      current.endSession()
    } else {
      set({
        kind: result.kind ?? current.kind ?? 'node',
        // Channels can deliver paused/output/error before invoke resolves.
        // The acknowledgement must not replace a more recent channel state.
        status: current.status === 'starting' ? 'running' : current.status,
      })
    }
    return true
  },

  setStatus: (status, message) => set({ status, statusMessage: message ?? '' }),

  setPaused: (frames, variables) => {
    const top = frames[0]
    const pending = takePendingOutputForSession(get().sessionId)
    set((state) => ({
      status: 'paused',
      frames,
      variables,
      currentFile: top?.file || null,
      currentLine: top?.line ?? null,
      statusMessage: '已暂停',
      ...(pending.length > 0 ? { consoleLines: appendLinesCapped(state.consoleLines, pending) } : {}),
    }))
  },

  setResumed: () => {
    set({
      status: 'running',
      currentFile: null,
      currentLine: null,
      frames: [],
      variables: [],
      statusMessage: '运行中',
    })
  },

  endSession: (message) => {
    const pending = takePendingOutputForSession(get().sessionId)
    consoleId += 1
    const incoming = message
      ? [...pending, { id: `c${consoleId}`, kind: 'system' as const, text: message }]
      : pending
    set((state) => ({
      status: 'idle',
      sessionId: null,
      kind: null,
      sessionFile: null,
      currentFile: null,
      currentLine: null,
      frames: [],
      variables: [],
      statusMessage: message ?? '',
      consoleLines: incoming.length > 0
        ? appendLinesCapped(state.consoleLines, incoming)
        : state.consoleLines,
    }))
  },

  addConsoleLine: (line) => {
    const pending = takePendingOutputForSession(get().sessionId)
    consoleId += 1
    const nextLine: DebugConsoleLine = { ...line, id: `c${consoleId}` }
    const incoming = pending.length > 0 ? [...pending, nextLine] : [nextLine]
    set((state) => ({
      consoleLines: appendLinesCapped(state.consoleLines, incoming),
    }))
  },

  clearConsole: () => {
    discardPendingOutput()
    set({ consoleLines: [] })
  },
}))

// #3: cross-window breakpoint sync. Breakpoints toggled in another window are
// written to localStorage; merge them into this window's store.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key !== BREAKPOINT_STORAGE_KEY) return
    useDebugStore.setState({ breakpoints: loadBreakpoints() })
  })
}

export function handleDebugEvent(sessionId: string, event: DebugEvent): void {
  const store = useDebugStore.getState()
  if (store.sessionId !== sessionId) return
  switch (event.event) {
    case 'started':
      useDebugStore.setState({
        kind: event.kind,
        status: store.status === 'starting' ? 'running' : store.status,
      })
      break
    case 'output':
      enqueueOutputLine(sessionId, { kind: event.kind === 'stderr' ? 'err' : 'out', text: event.text })
      break
    case 'paused':
      store.setPaused(event.frames, event.variables)
      break
    case 'resumed':
      store.setResumed()
      break
    case 'breakpoint-verified':
      break
    case 'eval-result':
      if (event.error !== undefined) {
        store.addConsoleLine({ kind: 'err', text: event.error })
      } else if (event.result !== undefined) {
        store.addConsoleLine({ kind: 'eval', text: event.result })
      } else {
        flushPendingOutput()
      }
      break
    case 'error': {
      // wps_10 D2: resolve the stable messageKey from the backend instead of
      // displaying a raw internal message. Raw text (older backends, or an
      // unknown key) is kept off the status bar and only enters the console
      // line, which is the diagnostic surface.
      let localized: string | undefined
      if (event.messageKey) {
        const translated = t(event.messageKey as TranslationKey)
        if (translated !== event.messageKey) localized = translated
      }
      const raw = event.message
      store.addConsoleLine({ kind: 'err', text: localized ?? raw ?? t('debugger.monitorFailed' as TranslationKey) })
      store.setStatus('error', localized ?? t('debugger.monitorFailed' as TranslationKey))
      if (raw && raw !== localized) console.warn('[debug] backend error event:', raw)
      break
    }
    case 'exit':
      store.endSession('调试会话已结束。')
      break
  }
}
