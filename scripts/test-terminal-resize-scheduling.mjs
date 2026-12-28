import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'
import esbuild from 'esbuild'

const terminalViewUrl = new URL('../src/components/layout/panel/TerminalView.tsx', import.meta.url)
const terminalViewSource = readFileSync(terminalViewUrl, 'utf8')

/**
 * Loads the real TerminalView.tsx module into a deterministic pure-Node
 * harness with controllable React hooks, ResizeObserver, rAF, timers,
 * document.querySelector, xterm Terminal/FitAddon, and desktopApi.process.
 */
function createTerminalHarness() {
  const transformed = esbuild.transformSync(terminalViewSource, {
    loader: 'tsx',
    jsx: 'transform',
    jsxFactory: '__h',
    jsxFragment: '__Frag',
    format: 'cjs',
    target: 'es2022',
  }).code

  const state = {
    isPanelResizing: false,
    hostConnected: true,
    hostWidth: 800,
    hostHeight: 300,
    nextCols: 80,
    nextRows: 24,
    fitCalls: 0,
    focusCalls: 0,
    disposeCalls: 0,
    starts: [],
    resizes: [],
    kills: [],
    rafCounter: 0,
    rafQueue: new Map(),
    cancelledRafs: new Set(),
    timerCounter: 0,
    timerQueue: new Map(),
    clearedTimers: new Set(),
    nowMs: 0,
    observers: [],
    windowListeners: new Map(),
  }

  let currentHost = null
  const createHost = () => ({
    get isConnected() {
      return state.hostConnected
    },
    get clientWidth() {
      return state.hostWidth
    },
    get clientHeight() {
      return state.hostHeight
    },
  })

  class MockResizeObserver {
    constructor(callback) {
      this.callback = callback
      this.targets = new Set()
      this.disconnected = false
      state.observers.push(this)
    }

    observe(target) {
      this.targets.add(target)
    }

    disconnect() {
      this.disconnected = true
      this.targets.clear()
    }

    trigger() {
      if (this.disconnected) return
      this.callback([], this)
    }
  }

  class MockTerminal {
    constructor() {
      this.cols = state.nextCols
      this.rows = state.nextRows
      this.disposed = false
    }

    loadAddon(addon) {
      addon._terminal = this
    }

    open() {}

    onData() {
      return { dispose() {} }
    }

    write() {}

    focus() {
      state.focusCalls += 1
    }

    dispose() {
      this.disposed = true
      state.disposeCalls += 1
    }
  }

  class MockFitAddon {
    fit() {
      state.fitCalls += 1
      if (this._terminal) {
        this._terminal.cols = state.nextCols
        this._terminal.rows = state.nextRows
      }
    }
  }

  const desktopApi = {
    process: {
      async terminalStart(sessionId, options) {
        state.starts.push({ sessionId, cols: options.cols, rows: options.rows })
        return { started: true, cwd: '/mock/cwd', sessionId }
      },
      async terminalResize(sessionId, cols, rows) {
        state.resizes.push({ sessionId, cols, rows })
        return { success: true }
      },
      async terminalWrite() {
        return { success: true }
      },
      async terminalKill(sessionId) {
        state.kills.push(sessionId)
        return { success: true }
      },
    },
  }

  // Minimal deterministic React hook runtime for single component instance.
  const hooks = []
  let hookIndex = 0
  let pendingEffects = []
  const effectCleanups = new Map()
  let activeProp = true
  let TerminalViewComponent = null
  let mounted = true

  function depsChanged(prev, next) {
    if (!prev || !next) return true
    if (prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true
    }
    return false
  }

  const reactMock = {
    useState(initial) {
      const idx = hookIndex++
      if (hooks.length <= idx) {
        hooks.push(typeof initial === 'function' ? initial() : initial)
      }
      const setState = (updater) => {
        const next = typeof updater === 'function' ? updater(hooks[idx]) : updater
        if (!Object.is(hooks[idx], next)) {
          hooks[idx] = next
          if (mounted) render()
        }
      }
      return [hooks[idx], setState]
    },
    useRef(initial) {
      const idx = hookIndex++
      if (hooks.length <= idx) {
        hooks.push({ current: initial })
      }
      return hooks[idx]
    },
    useCallback(fn, deps) {
      const idx = hookIndex++
      if (hooks.length <= idx || depsChanged(hooks[idx].deps, deps)) {
        hooks[idx] = { fn, deps }
      }
      return hooks[idx].fn
    },
    useEffect(fn, deps) {
      const idx = hookIndex++
      const prev = hooks[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        hooks[idx] = { deps }
        pendingEffects.push({ idx, fn })
      }
    },
  }

  function walkVNodes(node) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const child of node) walkVNodes(child)
      return
    }
    if (node.props && typeof node.props.ref === 'function' && node.props['data-terminal-session-id']) {
      if (!currentHost) currentHost = createHost()
      node.props.ref(currentHost)
    }
    if (node.children) walkVNodes(node.children)
  }

  function render() {
    hookIndex = 0
    pendingEffects = []
    const tree = TerminalViewComponent({ active: activeProp })
    walkVNodes(tree)
    const effectsToRun = pendingEffects.splice(0)
    for (const effect of effectsToRun) {
      const prevCleanup = effectCleanups.get(effect.idx)
      if (typeof prevCleanup === 'function') prevCleanup()
      const nextCleanup = effect.fn()
      effectCleanups.set(effect.idx, nextCleanup)
    }
  }

  function unmount() {
    mounted = false
    for (const cleanup of effectCleanups.values()) {
      if (typeof cleanup === 'function') cleanup()
    }
    effectCleanups.clear()
  }

  const requestAnimationFrame = (cb) => {
    const id = ++state.rafCounter
    state.rafQueue.set(id, cb)
    return id
  }

  const cancelAnimationFrame = (id) => {
    state.cancelledRafs.add(id)
    state.rafQueue.delete(id)
  }

  const setTimeoutMock = (cb, ms = 0) => {
    const id = ++state.timerCounter
    state.timerQueue.set(id, { cb, fireAt: state.nowMs + ms })
    return id
  }

  const clearTimeoutMock = (id) => {
    state.clearedTimers.add(id)
    state.timerQueue.delete(id)
  }

  const sandboxRequire = (specifier) => {
    if (specifier === '@/platform') return { desktopApi }
    if (specifier === 'react') return reactMock
    if (specifier === 'lucide-react') return { Plus: () => null, X: () => null }
    if (specifier === '@/components/ui/button') return { Button: () => null }
    if (specifier === '@/lib/i18n/runtime') return { useTranslation: () => ({ t: (k) => k }) }
    if (specifier === '@/lib/window-events') {
      return {
        isWindowEffectivelyHidden: () => false,
        subscribeWindowOccluded: () => () => {},
      }
    }
    throw new Error(`Unexpected require: ${specifier}`)
  }

  const dynamicImport = async (specifier) => {
    if (specifier === '@xterm/xterm') return { Terminal: MockTerminal }
    if (specifier === '@xterm/addon-fit') return { FitAddon: MockFitAddon }
    if (specifier === '@xterm/xterm/css/xterm.css') return {}
    throw new Error(`Unexpected import: ${specifier}`)
  }

  const patchedCode = transformed.replace(/\bimport\(/g, '__dynamicImport(')
  const moduleObj = { exports: {} }
  const context = vm.createContext({
    module: moduleObj,
    exports: moduleObj.exports,
    require: sandboxRequire,
    __dynamicImport: dynamicImport,
    __h: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    __Frag: Symbol('Fragment'),
    ResizeObserver: MockResizeObserver,
    requestAnimationFrame,
    cancelAnimationFrame,
    setTimeout: setTimeoutMock,
    clearTimeout: clearTimeoutMock,
    document: {
      querySelector(selector) {
        if (selector === '[data-panel-resizing="true"]') {
          return state.isPanelResizing ? {} : null
        }
        return null
      },
    },
    window: {
      addEventListener(type, fn) {
        state.windowListeners.set(type, fn)
      },
      removeEventListener(type) {
        state.windowListeners.delete(type)
      },
    },
    crypto: {
      randomUUID: () => '00000000-0000-4000-8000-000000000001',
    },
    console,
  })

  vm.runInContext(patchedCode, context)
  TerminalViewComponent = moduleObj.exports.TerminalView

  const flushMicrotasks = async () => {
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve()
    }
  }

  const flushRafs = () => {
    const entries = [...state.rafQueue.entries()]
    state.rafQueue.clear()
    for (const [, cb] of entries) cb(state.nowMs)
  }

  const advanceTime = (ms) => {
    state.nowMs += ms
    const ready = [...state.timerQueue.entries()]
      .filter(([, entry]) => entry.fireAt <= state.nowMs)
      .sort((a, b) => a[1].fireAt - b[1].fireAt)
    for (const [id, entry] of ready) {
      if (state.timerQueue.delete(id)) {
        entry.cb()
      }
    }
  }

  const triggerResize = () => {
    for (const observer of state.observers) observer.trigger()
  }

  return {
    state,
    async mount() {
      render()
      await flushMicrotasks()
    },
    unmount,
    flushMicrotasks,
    flushRafs,
    advanceTime,
    triggerResize,
  }
}

test('defers terminal fit and resize IPC during active [data-panel-resizing="true"] drag and flushes once on drag end', async () => {
  const h = createTerminalHarness()
  await h.mount()
  h.flushRafs()
  h.advanceTime(200)
  h.flushRafs()

  const baselineFitCalls = h.state.fitCalls
  assert.equal(h.state.starts.length, 1, 'terminalStart should run once on mount')
  assert.equal(h.state.resizes.length, 0, 'startup should not emit redundant terminalResize when cols/rows match terminalStart')

  // Simulate a 60-frame sidebar drag while [data-panel-resizing="true"] is active.
  h.state.isPanelResizing = true
  for (let frame = 1; frame <= 60; frame += 1) {
    h.state.hostWidth = 800 - frame * 3
    h.state.nextCols = 80 - Math.floor(frame / 4)
    h.state.nextRows = 24
    h.triggerResize()
    h.flushRafs()
    h.advanceTime(16)
  }

  assert.equal(h.state.resizes.length, 0, 'zero terminalResize IPC calls during active drag')
  assert.equal(h.state.fitCalls, baselineFitCalls, 'zero fitAddon.fit() calls during active drag')

  // Even if the user pauses mouse movement while still holding the drag handle,
  // settling must remain deferred while [data-panel-resizing="true"] is present.
  h.advanceTime(250)
  h.flushRafs()
  assert.equal(h.state.resizes.length, 0, 'still zero IPC while drag attribute remains set')

  // End the drag: remove [data-panel-resizing="true"] without firing another ResizeObserver tick.
  h.state.isPanelResizing = false
  h.advanceTime(150)
  h.flushRafs()

  assert.equal(h.state.resizes.length, 1, 'exactly one trailing terminalResize IPC after drag ends')
  assert.deepEqual(h.state.resizes[0], {
    sessionId: '00000000-0000-4000-8000-000000000001',
    cols: 65,
    rows: 24,
  })
  assert.equal(h.state.fitCalls, baselineFitCalls + 1, 'exactly one trailing fitAddon.fit() after drag ends')
  h.unmount()
})

test('coalesces vertical bottom-panel drags without data-panel-resizing and deduplicates unchanged (cols, rows)', async () => {
  const h = createTerminalHarness()
  await h.mount()
  h.flushRafs()
  h.advanceTime(200)
  h.flushRafs()

  // Simulate a 60-frame vertical BottomPanel drag (no data-panel-resizing attribute).
  h.state.isPanelResizing = false
  for (let frame = 1; frame <= 60; frame += 1) {
    h.state.hostHeight = 300 + frame * 2
    h.state.nextCols = 80
    h.state.nextRows = 24 + Math.floor(frame / 4)
    h.triggerResize()
    h.flushRafs()
    h.advanceTime(16)
  }

  // After the vertical drag stops, one final fit + terminalResize flushes.
  h.advanceTime(150)
  h.flushRafs()

  assert.equal(h.state.resizes.length, 1, 'vertical bottom-panel drag flushes one final resize after settling')
  assert.deepEqual(h.state.resizes[0], {
    sessionId: '00000000-0000-4000-8000-000000000001',
    cols: 80,
    rows: 39,
  })

  // Trigger another resize that resolves to the exact same (80, 39) grid.
  h.state.hostHeight = 422
  h.triggerResize()
  h.flushRafs()
  h.advanceTime(150)
  h.flushRafs()
  assert.equal(h.state.resizes.length, 1, 'unchanged (cols, rows) must not emit duplicate terminalResize IPC')

  // Hidden/disconnected host must be skipped completely.
  const fitCountBeforeHidden = h.state.fitCalls
  h.state.hostWidth = 0
  h.state.hostHeight = 0
  h.state.nextCols = 40
  h.state.nextRows = 10
  h.triggerResize()
  h.flushRafs()
  h.advanceTime(150)
  h.flushRafs()
  assert.equal(h.state.fitCalls, fitCountBeforeHidden, 'zero-size host skips fitAddon.fit()')
  assert.equal(h.state.resizes.length, 1, 'zero-size host skips terminalResize IPC')
  h.unmount()
})

test('schedules a single cancellable startup frame and cleans up pending resize work on unmount', async () => {
  const h = createTerminalHarness()
  await h.mount()

  // Exactly one startup requestAnimationFrame should be pending before flushing.
  assert.equal(h.state.rafQueue.size, 1, 'startup must schedule only one requestAnimationFrame')
  const [startupFrameId] = [...h.state.rafQueue.keys()]

  // Unmounting before the startup frame runs must cancel it.
  h.unmount()
  assert.equal(h.state.cancelledRafs.has(startupFrameId), true, 'startup requestAnimationFrame must be cancelled on unmount')
  assert.equal(h.state.rafQueue.size, 0, 'no pending rAF after unmount')
  assert.equal(h.state.timerQueue.size, 0, 'no pending settle timer after unmount')

  // Also verify pending resize rAF and settle timer are cancelled on unmount.
  const h2 = createTerminalHarness()
  await h2.mount()
  h2.flushRafs()
  h2.state.nextCols = 100
  h2.state.nextRows = 30
  h2.triggerResize()
  assert.equal(h2.state.rafQueue.size, 1, 'resize callback schedules one coalesced rAF')
  h2.unmount()
  assert.equal(h2.state.rafQueue.size, 0, 'unmount cancels pending resizeFrameId')
  assert.equal(h2.state.timerQueue.size, 0, 'unmount cancels pending resizeSettleTimer')
  assert.equal(h2.state.resizes.length, 0, 'no terminalResize IPC fires after unmount')
})
