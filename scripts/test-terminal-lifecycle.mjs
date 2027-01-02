import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'
import esbuild from 'esbuild'

const terminalViewUrl = new URL('../src/components/layout/panel/TerminalView.tsx', import.meta.url)
const terminalViewSource = readFileSync(terminalViewUrl, 'utf8')

function createLifecycleHarness(options = {}) {
  const {
    webglMode = 'ok', // 'ok' | 'throw-construct' | 'throw-load' | 'import-fail'
    canvasMode = 'ok', // 'ok' | 'throw-construct' | 'throw-load' | 'import-fail'
    initialDocumentHidden = false,
    initialWindowOccluded = false,
    initialWindowFocused = true,
    initialReducedMotion = false,
  } = options

  const transformed = esbuild.transformSync(terminalViewSource, {
    loader: 'tsx',
    jsx: 'transform',
    jsxFactory: '__h',
    jsxFragment: '__Frag',
    format: 'cjs',
    target: 'es2022',
  }).code

  let uuidCounter = 0
  const state = {
    documentHidden: initialDocumentHidden,
    windowOccluded: initialWindowOccluded,
    windowFocused: initialWindowFocused,
    reducedMotion: initialReducedMotion,
    terminals: [],
    hosts: new Map(),
    tabButtons: new Map(),
    newTerminalButton: null,
    focusedElement: null,
    rafCallbacks: new Map(),
    nextRafId: 1,
    eventHandlers: new Map(),
    windowListeners: new Map(),
    documentListeners: new Map(),
    windowOccludedListeners: new Set(),
    windowOccludedSubscribeCount: 0,
    windowOccludedUnsubscribeCount: 0,
    mediaListeners: new Set(),
    activeWebglInstances: new Set(),
    peakActiveWebglContexts: 0,
    webglConstructCount: 0,
    canvasConstructCount: 0,
    webglContextLossCallbacks: [],
    webglDisposeCount: 0,
    canvasDisposeCount: 0,
    dynamicImports: [],
  }

  class MockResizeObserver {
    observe() {}
    disconnect() {}
  }

  class MockTerminal {
    constructor(opts) {
      this.initOptions = opts
      this.options = {
        cursorBlink: opts?.cursorBlink,
        theme: { ...opts?.theme },
      }
      this.cols = 80
      this.rows = 24
      this.writes = []
      this.addons = []
      this.focusCount = 0
      this.disposed = false
      state.terminals.push(this)
    }

    loadAddon(addon) {
      if (addon._kind === 'webgl' && webglMode === 'throw-load') {
        throw new Error('WebGL loadAddon failed')
      }
      if (addon._kind === 'canvas' && canvasMode === 'throw-load') {
        throw new Error('Canvas loadAddon failed')
      }
      addon._terminal = this
      this.addons.push(addon)
    }

    open(host) {
      this.host = host
    }

    onData() {
      return { dispose() {} }
    }

    write(text) {
      this.writes.push(text)
    }

    focus() {
      this.focusCount += 1
      state.focusedElement = this
    }

    dispose() {
      this.disposed = true
    }
  }

  class MockFitAddon {
    fit() {}
  }

  class MockWebglAddon {
    constructor() {
      state.webglConstructCount += 1
      if (webglMode === 'throw-construct') {
        throw new Error('WebGL context unavailable')
      }
      this._kind = 'webgl'
      this.disposed = false
      this._lossListeners = new Set()
      state.activeWebglInstances.add(this)
      if (state.activeWebglInstances.size > state.peakActiveWebglContexts) {
        state.peakActiveWebglContexts = state.activeWebglInstances.size
      }
    }

    onContextLoss(cb) {
      this._lossListeners.add(cb)
      const entry = { addon: this, cb }
      state.webglContextLossCallbacks.push(entry)
      return {
        dispose: () => {
          this._lossListeners.delete(cb)
        },
      }
    }

    triggerContextLoss() {
      for (const cb of [...this._lossListeners]) cb()
    }

    dispose() {
      if (!this.disposed) {
        this.disposed = true
        state.webglDisposeCount += 1
        state.activeWebglInstances.delete(this)
      }
    }
  }

  class MockCanvasAddon {
    constructor() {
      state.canvasConstructCount += 1
      if (canvasMode === 'throw-construct') {
        throw new Error('Canvas 2D unavailable')
      }
      this._kind = 'canvas'
      this.disposed = false
    }

    dispose() {
      if (!this.disposed) {
        this.disposed = true
        state.canvasDisposeCount += 1
      }
    }
  }

  const desktopApi = {
    process: {
      async terminalStart(sessionId, _options, onEvent) {
        state.eventHandlers.set(sessionId, onEvent)
        return { started: true, cwd: '/mock/cwd', sessionId }
      },
      async terminalResize() {
        return { success: true }
      },
      async terminalWrite() {
        return { success: true }
      },
      async terminalKill() {
        return { success: true }
      },
    },
  }

  const hooks = []
  let hookIndex = 0
  let pendingEffects = []
  const effectCleanups = new Map()
  let activeProp = true
  let TerminalViewComponent = null
  let mounted = true
  let lastTree = null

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

  function findNodes(node, predicate, out = []) {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) {
      for (const child of node) findNodes(child, predicate, out)
      return out
    }
    if (predicate(node)) out.push(node)
    if (node.children) findNodes(node.children, predicate, out)
    return out
  }

  function attachHostRefs(node) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const child of node) attachHostRefs(child)
      return
    }
    const sessionId = node.props?.['data-terminal-session-id']
    if (sessionId && typeof node.props.ref === 'function') {
      let host = state.hosts.get(sessionId)
      if (!host) {
        host = {
          isConnected: true,
          clientWidth: 800,
          clientHeight: 300,
          dataset: {},
        }
        state.hosts.set(sessionId, host)
      }
      node.props.ref(host)
    }
    if (node.props?.role === 'tab' && typeof node.props.id === 'string' && typeof node.props.ref === 'function') {
      let tabEl = state.tabButtons.get(node.props.id)
      if (!tabEl) {
        tabEl = {
          id: node.props.id,
          focusCount: 0,
          focus() {
            this.focusCount += 1
            state.focusedElement = tabEl
          },
        }
        state.tabButtons.set(node.props.id, tabEl)
      }
      node.props.ref(tabEl)
    }
    if (node.props?.['data-testid'] === 'terminal-new' && node.props.ref && typeof node.props.ref === 'object') {
      if (!state.newTerminalButton) {
        state.newTerminalButton = {
          id: 'terminal-new',
          focusCount: 0,
          focus() {
            this.focusCount += 1
            state.focusedElement = state.newTerminalButton
          },
        }
      }
      node.props.ref.current = state.newTerminalButton
    }
    if (node.children) attachHostRefs(node.children)
  }

  function render() {
    hookIndex = 0
    pendingEffects = []
    lastTree = TerminalViewComponent({ active: activeProp })
    attachHostRefs(lastTree)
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

  const sandboxRequire = (specifier) => {
    if (specifier === '@/platform') return { desktopApi }
    if (specifier === 'react') return reactMock
    if (specifier === 'lucide-react') return { Plus: () => null, X: () => null }
    if (specifier === '@/components/ui/button') return { Button: (props) => ({ type: 'button', props, children: [] }) }
    if (specifier === '@/lib/i18n/runtime') return { useTranslation: () => ({ t: (k) => k }) }
    if (specifier === '@/lib/window-events') {
      return {
        isWindowEffectivelyHidden: () => state.windowOccluded,
        subscribeWindowOccluded: (listener) => {
          state.windowOccludedSubscribeCount += 1
          state.windowOccludedListeners.add(listener)
          let active = true
          return () => {
            if (!active) return
            active = false
            state.windowOccludedUnsubscribeCount += 1
            state.windowOccludedListeners.delete(listener)
          }
        },
      }
    }
    throw new Error(`Unexpected require: ${specifier}`)
  }

  const dynamicImport = async (specifier) => {
    state.dynamicImports.push(specifier)
    if (specifier === '@xterm/xterm') return { Terminal: MockTerminal }
    if (specifier === '@xterm/addon-fit') return { FitAddon: MockFitAddon }
    if (specifier === '@xterm/xterm/css/xterm.css') return {}
    if (specifier === '@xterm/addon-webgl') {
      if (webglMode === 'import-fail') throw new Error('WebGL module unavailable')
      return { WebglAddon: MockWebglAddon }
    }
    if (specifier === '@xterm/addon-canvas') {
      if (canvasMode === 'import-fail') throw new Error('Canvas module unavailable')
      return { CanvasAddon: MockCanvasAddon }
    }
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
    requestAnimationFrame: (cb) => {
      const id = state.nextRafId++
      state.rafCallbacks.set(id, cb)
      return id
    },
    cancelAnimationFrame: (id) => {
      state.rafCallbacks.delete(id)
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    document: {
      get hidden() {
        return state.documentHidden
      },
      hasFocus() {
        return state.windowFocused
      },
      querySelector() {
        return null
      },
      addEventListener(type, fn) {
        if (!state.documentListeners.has(type)) state.documentListeners.set(type, new Set())
        state.documentListeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        state.documentListeners.get(type)?.delete(fn)
      },
    },
    window: {
      addEventListener(type, fn) {
        if (!state.windowListeners.has(type)) state.windowListeners.set(type, new Set())
        state.windowListeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        state.windowListeners.get(type)?.delete(fn)
      },
      matchMedia() {
        return {
          get matches() {
            return state.reducedMotion
          },
          addEventListener(_type, fn) {
            state.mediaListeners.add(fn)
          },
          removeEventListener(_type, fn) {
            state.mediaListeners.delete(fn)
          },
        }
      },
    },
    crypto: {
      randomUUID: () => `00000000-0000-4000-8000-00000000000${++uuidCounter}`,
    },
    console,
  })

  vm.runInContext(patchedCode, context)
  TerminalViewComponent = moduleObj.exports.TerminalView

  const flushMicrotasks = async () => {
    for (let i = 0; i < 12; i += 1) {
      await Promise.resolve()
    }
  }

  return {
    exports: moduleObj.exports,
    state,
    async mount(active = true) {
      activeProp = active
      render()
      await flushMicrotasks()
    },
    async setActive(nextActive) {
      activeProp = nextActive
      render()
      await flushMicrotasks()
    },
    async clickNewTerminal() {
      const btn = findNodes(lastTree, (n) => n.props?.['data-testid'] === 'terminal-new')[0]
      assert.ok(btn && typeof btn.props.onClick === 'function', 'terminal-new button should exist')
      btn.props.onClick()
      await flushMicrotasks()
    },
    async selectTab(ordinal) {
      const tab = findNodes(lastTree, (n) => n.props?.['data-testid'] === `terminal-tab-${ordinal}`)[0]
      assert.ok(tab, `terminal-tab-${ordinal} should exist`)
      const button = findNodes(tab, (n) => n.type === 'button' && typeof n.props?.onClick === 'function')[0]
      assert.ok(button, `tab ${ordinal} select button should exist`)
      button.props.onClick()
      await flushMicrotasks()
    },
    getTree() {
      return lastTree
    },
    findNodes(predicate, root = lastTree) {
      return findNodes(root, predicate)
    },
    async pressKeyOnTab(ordinal, key) {
      const wrapper = findNodes(lastTree, (n) => n.props?.['data-testid'] === `terminal-tab-${ordinal}`)[0]
      assert.ok(wrapper, `terminal-tab-${ordinal} should exist`)
      const tabBtn = findNodes(wrapper, (n) => n.props?.role === 'tab')[0]
      assert.ok(tabBtn && typeof tabBtn.props.onKeyDown === 'function', `tab ${ordinal} role="tab" button should have onKeyDown`)
      let defaultPrevented = false
      tabBtn.props.onKeyDown({
        key,
        preventDefault() {
          defaultPrevented = true
        },
      })
      await flushMicrotasks()
      return { defaultPrevented }
    },
    async closeTab(ordinal, { keyboard = false } = {}) {
      const closeBtn = findNodes(lastTree, (n) => n.props?.['data-testid'] === `terminal-close-${ordinal}`)[0]
      assert.ok(closeBtn && typeof closeBtn.props.onClick === 'function', `terminal-close-${ordinal} should exist`)
      closeBtn.props.onClick({ detail: keyboard ? 0 : 1 })
      await flushMicrotasks()
    },
    async flushAnimationFrames() {
      const callbacks = [...state.rafCallbacks.entries()]
      state.rafCallbacks.clear()
      for (const [, cb] of callbacks) {
        cb()
      }
      await flushMicrotasks()
    },
    async dispatchWindowEvent(type) {
      if (type === 'blur') state.windowFocused = false
      if (type === 'focus') state.windowFocused = true
      for (const fn of [...(state.windowListeners.get(type) ?? [])]) fn()
      await flushMicrotasks()
    },
    async setDocumentHidden(hidden) {
      state.documentHidden = hidden
      for (const fn of [...(state.documentListeners.get('visibilitychange') ?? [])]) fn()
      await flushMicrotasks()
    },
    async setWindowOccluded(occluded) {
      const changed = state.windowOccluded !== occluded
      state.windowOccluded = occluded
      if (changed) {
        for (const fn of [...state.windowOccludedListeners]) fn(occluded)
      }
      await flushMicrotasks()
    },
    async setReducedMotion(reduced) {
      state.reducedMotion = reduced
      for (const fn of [...state.mediaListeners]) fn({ matches: reduced })
      await flushMicrotasks()
    },
    emitOutput(sessionId, text) {
      const handler = state.eventHandlers.get(sessionId)
      assert.ok(handler, `missing terminalStart handler for ${sessionId}`)
      handler({ sessionId, type: 'output', text })
    },
    unmount,
  }
}

test('TerminalOutputBuffer preserves order, coalesces chunks, bounds memory, and preserves prompt/UTF-16/ANSI integrity', () => {
  const h = createLifecycleHarness()
  const { TerminalOutputBuffer } = h.exports

  // Basic FIFO + coalescing without truncation
  const buf = new TerminalOutputBuffer(128)
  buf.enqueue('line 1\r\n')
  buf.enqueue('line 2\r\n')
  buf.enqueue('user@host$ ')
  assert.equal(buf.truncated, false)
  assert.equal(buf.flush(), 'line 1\r\nline 2\r\nuser@host$ ')
  assert.equal(buf.isEmpty, true)
  assert.equal(buf.size, 0)

  // Bounded cap drops oldest output and preserves trailing prompt with SGR reset
  const bounded = new TerminalOutputBuffer(64)
  for (let i = 0; i < 20; i += 1) {
    bounded.enqueue(`\u001b[32mline-${String(i).padStart(2, '0')}\u001b[0m\r\n`)
  }
  const prompt = '\u001b[36m~/repo$\u001b[0m '
  bounded.enqueue(prompt)
  assert.equal(bounded.truncated, true)
  assert.ok(bounded.size <= 64, `buffer size ${bounded.size} should stay within budget`)
  const flushed = bounded.flush()
  assert.ok(flushed.startsWith('\u001b[0m'), 'truncated flush should reset SGR state')
  assert.ok(flushed.endsWith(prompt), 'truncated flush must preserve the trailing prompt')
  assert.ok(!flushed.includes('line-00'), 'oldest lines should have been dropped')

  // Single-line multi-byte surrogate pair + ANSI CSI safety (no split surrogate or broken CSI)
  const emojiBuf = new TerminalOutputBuffer(30)
  // High+low surrogate emoji repeated + CSI color sequence + prompt
  const payload = '😀'.repeat(10) + '\u001b[38;2;255;0;0mTAIL> '
  emojiBuf.enqueue(payload)
  const out = emojiBuf.flush()
  // Verify no orphaned low/high surrogate at start after SGR reset
  const afterReset = out.slice('\u001b[0m'.length)
  assert.ok(afterReset.length > 0)
  const firstCode = afterReset.charCodeAt(0)
  assert.ok(
    !(firstCode >= 0xdc00 && firstCode <= 0xdfff),
    `must not start with orphaned low surrogate (got 0x${firstCode.toString(16)})`,
  )
  assert.ok(out.endsWith('TAIL> '), 'must preserve tail prompt')
  // Must not leave broken CSI fragment like "255;0;0m"
  assert.ok(!afterReset.startsWith('255;0;0m'), 'must not start inside a split CSI sequence')
})

test('initializes opaque #1e1e1e background and pauses cursorBlink across tab, panel, blur, visibility, and reduced motion', async () => {
  const h = createLifecycleHarness()
  await h.mount(true)

  assert.equal(h.state.terminals.length, 1)
  const term1 = h.state.terminals[0]
  assert.equal(term1.initOptions.theme.background, '#1e1e1e')
  assert.equal(term1.options.cursorBlink, true)

  // Window blur pauses blinking; focus restores it
  await h.dispatchWindowEvent('blur')
  assert.equal(term1.options.cursorBlink, false)
  await h.dispatchWindowEvent('focus')
  assert.equal(term1.options.cursorBlink, true)

  // Document hidden pauses blinking; visible restores it
  await h.setDocumentHidden(true)
  assert.equal(term1.options.cursorBlink, false)
  await h.setDocumentHidden(false)
  assert.equal(term1.options.cursorBlink, true)

  // prefers-reduced-motion: reduce pauses blinking; clearing restores it
  await h.setReducedMotion(true)
  assert.equal(term1.options.cursorBlink, false)
  await h.setReducedMotion(false)
  assert.equal(term1.options.cursorBlink, true)

  // Panel collapse (active=false) pauses blinking; reopening restores it
  await h.setActive(false)
  assert.equal(term1.options.cursorBlink, false)
  await h.setActive(true)
  assert.equal(term1.options.cursorBlink, true)

  // Creating tab 2 pauses blinking on tab 1 and enables it on tab 2
  await h.clickNewTerminal()
  assert.equal(h.state.terminals.length, 2)
  const term2 = h.state.terminals[1]
  assert.equal(term1.options.cursorBlink, false)
  assert.equal(term2.options.cursorBlink, true)

  // Switching back to tab 1 reverses blinking
  await h.selectTab(1)
  assert.equal(term1.options.cursorBlink, true)
  assert.equal(term2.options.cursorBlink, false)

  h.unmount()
})

test('buffers PTY output for hidden tabs and collapsed panels and flushes coalesced output in order on activation', async () => {
  const h = createLifecycleHarness()
  await h.mount(true)
  await h.clickNewTerminal()

  const id1 = '00000000-0000-4000-8000-000000000001'
  const id2 = '00000000-0000-4000-8000-000000000002'
  const term1 = h.state.terminals[0]
  const term2 = h.state.terminals[1]

  // Tab 2 is active, tab 1 is hidden
  h.emitOutput(id1, 'chunk-1\r\n')
  h.emitOutput(id1, 'chunk-2\r\n')
  h.emitOutput(id1, '$ ')
  assert.equal(term1.writes.length, 0, 'hidden tab must not call terminal.write')

  // Active tab 2 still receives output immediately
  h.emitOutput(id2, 'active-output\r\n')
  assert.deepEqual(term2.writes, ['active-output\r\n'])

  // Switching to tab 1 flushes coalesced buffered output in one write
  await h.selectTab(1)
  assert.deepEqual(term1.writes, ['chunk-1\r\nchunk-2\r\n$ '])

  // Collapsing panel buffers output for the active tab too
  await h.setActive(false)
  h.emitOutput(id1, 'while-collapsed-1\r\n')
  h.emitOutput(id1, 'while-collapsed-2\r\n')
  assert.equal(term1.writes.length, 1, 'collapsed panel must buffer output without calling terminal.write')

  // Reopening panel flushes buffered output
  await h.setActive(true)
  assert.deepEqual(term1.writes, [
    'chunk-1\r\nchunk-2\r\n$ ',
    'while-collapsed-1\r\nwhile-collapsed-2\r\n',
  ])

  // Document hidden also buffers output until visible again
  await h.setDocumentHidden(true)
  h.emitOutput(id1, 'while-doc-hidden\r\n')
  assert.equal(term1.writes.length, 2)
  await h.setDocumentHidden(false)
  assert.deepEqual(term1.writes, [
    'chunk-1\r\nchunk-2\r\n$ ',
    'while-collapsed-1\r\nwhile-collapsed-2\r\n',
    'while-doc-hidden\r\n',
  ])

  h.unmount()
})

test('maintains at most one active WebGL context across 4 sessions and releases it when hidden', async () => {
  const h = createLifecycleHarness({ webglMode: 'ok', canvasMode: 'ok' })
  await h.mount(true)
  assert.equal(h.state.activeWebglInstances.size, 1)
  assert.equal(h.state.hosts.get('00000000-0000-4000-8000-000000000001').dataset.terminalRenderer, 'webgl')

  // Open sessions 2, 3, and 4
  await h.clickNewTerminal()
  await h.clickNewTerminal()
  await h.clickNewTerminal()
  assert.equal(h.state.terminals.length, 4)
  assert.equal(h.state.activeWebglInstances.size, 1, 'only the active tab may hold a WebGL context')
  assert.equal(h.state.peakActiveWebglContexts, 1, 'peak concurrent WebGL contexts must never exceed 1')
  assert.equal(h.state.hosts.get('00000000-0000-4000-8000-000000000001').dataset.terminalRenderer, 'dom')
  assert.equal(h.state.hosts.get('00000000-0000-4000-8000-000000000004').dataset.terminalRenderer, 'webgl')

  // Switching tabs disposes old WebGL before activating new WebGL
  await h.selectTab(2)
  assert.equal(h.state.activeWebglInstances.size, 1)
  assert.equal(h.state.peakActiveWebglContexts, 1)
  assert.equal(h.state.hosts.get('00000000-0000-4000-8000-000000000002').dataset.terminalRenderer, 'webgl')
  assert.equal(h.state.hosts.get('00000000-0000-4000-8000-000000000004').dataset.terminalRenderer, 'dom')

  // Collapsing panel releases the active WebGL context completely
  await h.setActive(false)
  assert.equal(h.state.activeWebglInstances.size, 0, 'collapsed panel must release active WebGL context')
  assert.equal(h.state.hosts.get('00000000-0000-4000-8000-000000000002').dataset.terminalRenderer, 'dom')

  // Reopening panel restores WebGL on active tab
  await h.setActive(true)
  assert.equal(h.state.activeWebglInstances.size, 1)
  assert.equal(h.state.peakActiveWebglContexts, 1)

  h.unmount()
  assert.equal(h.state.activeWebglInstances.size, 0)
})

test('falls back from WebGL to Canvas on construction error, onContextLoss, and to DOM when Canvas also fails', async () => {
  // 1. WebGL constructor throws -> falls back to Canvas
  const h1 = createLifecycleHarness({ webglMode: 'throw-construct', canvasMode: 'ok' })
  await h1.mount(true)
  assert.equal(h1.state.hosts.get('00000000-0000-4000-8000-000000000001').dataset.terminalRenderer, 'canvas')
  assert.equal(h1.state.canvasConstructCount, 1)
  h1.unmount()

  // 2. WebGL starts OK, then emits onContextLoss -> disposes WebGL and falls back to Canvas
  const h2 = createLifecycleHarness({ webglMode: 'ok', canvasMode: 'ok' })
  await h2.mount(true)
  assert.equal(h2.state.hosts.get('00000000-0000-4000-8000-000000000001').dataset.terminalRenderer, 'webgl')
  assert.equal(h2.state.activeWebglInstances.size, 1)
  const [webglInstance] = [...h2.state.activeWebglInstances]
  webglInstance.triggerContextLoss()
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(h2.state.activeWebglInstances.size, 0)
  assert.equal(h2.state.hosts.get('00000000-0000-4000-8000-000000000001').dataset.terminalRenderer, 'canvas')
  h2.unmount()

  // 3. Both WebGL and Canvas fail -> falls back cleanly to DOM without crashing
  const h3 = createLifecycleHarness({ webglMode: 'throw-load', canvasMode: 'throw-load' })
  await h3.mount(true)
  assert.equal(h3.state.hosts.get('00000000-0000-4000-8000-000000000001').dataset.terminalRenderer, 'dom')
  h3.emitOutput('00000000-0000-4000-8000-000000000001', 'still works on DOM\r\n')
  assert.deepEqual(h3.state.terminals[0].writes, ['still works on DOM\r\n'])
  h3.unmount()
})

test('disposes WebGL, pauses cursorBlink, and buffers PTY output on window occlusion even when document.hidden is false', async () => {
  const h = createLifecycleHarness({ webglMode: 'ok', canvasMode: 'ok' })
  await h.mount(true)

  const id1 = '00000000-0000-4000-8000-000000000001'
  const term1 = h.state.terminals[0]
  const host1 = h.state.hosts.get(id1)

  assert.equal(h.state.documentHidden, false)
  assert.equal(h.state.activeWebglInstances.size, 1)
  assert.equal(host1.dataset.terminalRenderer, 'webgl')
  assert.equal(term1.options.cursorBlink, true)

  // Window becomes occluded while document.hidden remains false
  await h.setWindowOccluded(true)
  assert.equal(h.state.documentHidden, false)
  assert.equal(h.state.activeWebglInstances.size, 0, 'occluded window must immediately release WebGL renderer')
  assert.equal(h.state.webglDisposeCount, 1)
  assert.equal(host1.dataset.terminalRenderer, 'dom')
  assert.equal(term1.options.cursorBlink, false)
  assert.equal(host1.dataset.terminalCursorBlink, 'false')

  // PTY output received while occluded is buffered instead of written directly
  h.emitOutput(id1, 'occluded-line-1\r\n')
  h.emitOutput(id1, 'occluded-line-2\r\n')
  h.emitOutput(id1, '$ ')
  assert.equal(term1.writes.length, 0, 'occluded terminal must buffer PTY output without calling terminal.write')

  // Window becomes visible again -> coalesced flush in FIFO order + single WebGL restored
  await h.setWindowOccluded(false)
  assert.deepEqual(term1.writes, ['occluded-line-1\r\noccluded-line-2\r\n$ '])
  assert.equal(h.state.activeWebglInstances.size, 1)
  assert.equal(h.state.peakActiveWebglContexts, 1)
  assert.equal(host1.dataset.terminalRenderer, 'webgl')
  assert.equal(term1.options.cursorBlink, true)
  assert.equal(host1.dataset.terminalCursorBlink, 'true')

  h.unmount()
  assert.equal(h.state.activeWebglInstances.size, 0)
})

test('does not eagerly create WebGL context when initially mounted while window is occluded', async () => {
  const h = createLifecycleHarness({
    webglMode: 'ok',
    canvasMode: 'ok',
    initialDocumentHidden: false,
    initialWindowOccluded: true,
  })
  await h.mount(true)

  const id1 = '00000000-0000-4000-8000-000000000001'
  const term1 = h.state.terminals[0]
  const host1 = h.state.hosts.get(id1)

  assert.equal(h.state.webglConstructCount, 0, 'must not construct WebGL context while initially occluded')
  assert.equal(h.state.activeWebglInstances.size, 0)
  assert.equal(host1.dataset.terminalRenderer, 'dom')
  assert.equal(term1.options.cursorBlink, false)

  h.emitOutput(id1, 'early-output\r\n')
  assert.equal(term1.writes.length, 0)

  await h.setWindowOccluded(false)
  assert.deepEqual(term1.writes, ['early-output\r\n'])
  assert.equal(h.state.webglConstructCount, 1)
  assert.equal(h.state.activeWebglInstances.size, 1)
  assert.equal(h.state.peakActiveWebglContexts, 1)
  assert.equal(host1.dataset.terminalRenderer, 'webgl')
  assert.equal(term1.options.cursorBlink, true)

  h.unmount()
})

test('combines document.hidden and windowOccluded overlaps and unsubscribes on unmount', async () => {
  const h = createLifecycleHarness({ webglMode: 'ok', canvasMode: 'ok' })
  await h.mount(true)

  const id1 = '00000000-0000-4000-8000-000000000001'
  const term1 = h.state.terminals[0]
  const host1 = h.state.hosts.get(id1)

  assert.equal(h.state.windowOccludedSubscribeCount, 1)
  assert.equal(h.state.windowOccludedUnsubscribeCount, 0)
  assert.equal(h.state.windowOccludedListeners.size, 1)

  // Overlap order A: documentHidden -> windowOccluded -> !documentHidden (still hidden) -> !windowOccluded (visible)
  await h.setDocumentHidden(true)
  await h.setWindowOccluded(true)
  h.emitOutput(id1, 'overlap-a-1\r\n')
  assert.equal(h.state.activeWebglInstances.size, 0)
  assert.equal(term1.options.cursorBlink, false)

  await h.setDocumentHidden(false)
  h.emitOutput(id1, 'overlap-a-2\r\n')
  assert.equal(h.state.activeWebglInstances.size, 0, 'must stay hidden while windowOccluded is still true')
  assert.equal(term1.options.cursorBlink, false)
  assert.equal(term1.writes.length, 0)

  await h.setWindowOccluded(false)
  assert.deepEqual(term1.writes, ['overlap-a-1\r\noverlap-a-2\r\n'])
  assert.equal(h.state.activeWebglInstances.size, 1)
  assert.equal(host1.dataset.terminalRenderer, 'webgl')
  assert.equal(term1.options.cursorBlink, true)

  // Overlap order B: windowOccluded -> documentHidden -> !windowOccluded (still hidden) -> !documentHidden (visible)
  await h.setWindowOccluded(true)
  await h.setDocumentHidden(true)
  h.emitOutput(id1, 'overlap-b-1\r\n')

  await h.setWindowOccluded(false)
  h.emitOutput(id1, 'overlap-b-2\r\n')
  assert.equal(h.state.activeWebglInstances.size, 0, 'must stay hidden while document.hidden is still true')
  assert.equal(term1.options.cursorBlink, false)
  assert.equal(term1.writes.length, 1)

  await h.setDocumentHidden(false)
  assert.deepEqual(term1.writes, [
    'overlap-a-1\r\noverlap-a-2\r\n',
    'overlap-b-1\r\noverlap-b-2\r\n',
  ])
  assert.equal(h.state.activeWebglInstances.size, 1)
  assert.equal(h.state.peakActiveWebglContexts, 1)
  assert.equal(term1.options.cursorBlink, true)

  // Unmount cleanly removes window occlusion subscription
  h.unmount()
  assert.equal(h.state.windowOccludedSubscribeCount, 1)
  assert.equal(h.state.windowOccludedUnsubscribeCount, 1)
  assert.equal(h.state.windowOccludedListeners.size, 0)
})

test('exposes WAI-ARIA tablist/tab/tabpanel semantics without nested buttons and uses bottomPanel.newTerminal label', async () => {
  const h = createLifecycleHarness()
  await h.mount(true)
  await h.clickNewTerminal()

  const id1 = '00000000-0000-4000-8000-000000000001'
  const id2 = '00000000-0000-4000-8000-000000000002'

  const tablists = h.findNodes((n) => n.props?.role === 'tablist')
  assert.equal(tablists.length, 1, 'should render one role="tablist"')
  assert.equal(tablists[0].props['aria-label'], 'bottomPanel.terminalSessions')

  const newBtn = h.findNodes((n) => n.props?.['data-testid'] === 'terminal-new')[0]
  assert.ok(newBtn, 'terminal-new button should exist')
  assert.equal(newBtn.props['aria-label'], 'bottomPanel.newTerminal')

  const wrappers = h.findNodes((n) => typeof n.props?.['data-testid'] === 'string' && n.props['data-testid'].startsWith('terminal-tab-'))
  assert.equal(wrappers.length, 2)
  for (const wrapper of wrappers) {
    assert.equal(wrapper.props.role, 'presentation', 'session wrapper must use role="presentation"')
  }

  const tabs = h.findNodes((n) => n.props?.role === 'tab')
  assert.equal(tabs.length, 2)
  for (const tab of tabs) {
    assert.equal(tab.type, 'button', 'role="tab" must be on the switch <button>')
    const nestedButtons = h.findNodes((n) => n !== tab && n.type === 'button', tab)
    assert.equal(nestedButtons.length, 0, 'role="tab" must not nest interactive buttons')
  }

  assert.equal(tabs[0].props.id, `terminal-tab-${id1}`)
  assert.equal(tabs[0].props['aria-selected'], false)
  assert.equal(tabs[0].props['aria-controls'], `terminal-tabpanel-${id1}`)
  assert.equal(tabs[0].props.tabIndex, -1)

  assert.equal(tabs[1].props.id, `terminal-tab-${id2}`)
  assert.equal(tabs[1].props['aria-selected'], true)
  assert.equal(tabs[1].props['aria-controls'], `terminal-tabpanel-${id2}`)
  assert.equal(tabs[1].props.tabIndex, 0)

  const panels = h.findNodes((n) => n.props?.role === 'tabpanel')
  assert.equal(panels.length, 2)
  assert.equal(panels[0].props.id, `terminal-tabpanel-${id1}`)
  assert.equal(panels[0].props['aria-labelledby'], `terminal-tab-${id1}`)
  assert.equal(panels[0].props.hidden, true)

  assert.equal(panels[1].props.id, `terminal-tabpanel-${id2}`)
  assert.equal(panels[1].props['aria-labelledby'], `terminal-tab-${id2}`)
  assert.equal(panels[1].props.hidden, false)

  h.unmount()
})

test('supports ArrowLeft, ArrowRight, Home, End, Enter, and Space tab navigation without xterm stealing focus and hands off focus on keyboard close', async () => {
  const h = createLifecycleHarness()
  await h.mount(true)
  await h.flushAnimationFrames()

  const id1 = '00000000-0000-4000-8000-000000000001'
  const term1 = h.state.terminals[0]

  // Single-session boundary: ArrowRight / Home / End keep tab 1 active and focused without throwing
  const singleRes = await h.pressKeyOnTab(1, 'ArrowRight')
  assert.equal(singleRes.defaultPrevented, true)
  assert.equal(h.state.focusedElement, h.state.tabButtons.get(`terminal-tab-${id1}`))

  // Add sessions 2 and 3 (session 3 becomes active)
  await h.clickNewTerminal()
  await h.clickNewTerminal()
  await h.flushAnimationFrames()
  const id2 = '00000000-0000-4000-8000-000000000002'
  const id3 = '00000000-0000-4000-8000-000000000003'
  const term2 = h.state.terminals[1]
  const term3 = h.state.terminals[2]

  const term1FocusBefore = term1.focusCount
  const term2FocusBefore = term2.focusCount
  const term3FocusBefore = term3.focusCount

  // ArrowRight wraps from tab 3 -> tab 1, preserving tablist focus even after rAF runs
  await h.pressKeyOnTab(3, 'ArrowRight')
  await h.flushAnimationFrames()
  assert.equal(h.state.focusedElement, h.state.tabButtons.get(`terminal-tab-${id1}`))
  assert.equal(term1.focusCount, term1FocusBefore, 'rAF must not steal focus to xterm after ArrowRight')

  // End jumps to tab 3, preserving tablist focus
  await h.pressKeyOnTab(1, 'End')
  await h.flushAnimationFrames()
  assert.equal(h.state.focusedElement, h.state.tabButtons.get(`terminal-tab-${id3}`))
  assert.equal(term3.focusCount, term3FocusBefore, 'rAF must not steal focus to xterm after End')

  // ArrowLeft moves from tab 3 -> tab 2, preserving tablist focus
  await h.pressKeyOnTab(3, 'ArrowLeft')
  await h.flushAnimationFrames()
  assert.equal(h.state.focusedElement, h.state.tabButtons.get(`terminal-tab-${id2}`))
  assert.equal(term2.focusCount, term2FocusBefore, 'rAF must not steal focus to xterm after ArrowLeft')

  // Home jumps to tab 1
  await h.pressKeyOnTab(2, 'Home')
  await h.flushAnimationFrames()
  assert.equal(h.state.focusedElement, h.state.tabButtons.get(`terminal-tab-${id1}`))

  // Enter hands focus into xterm
  await h.pressKeyOnTab(1, 'Enter')
  assert.equal(term1.focusCount, term1FocusBefore + 1, 'Enter on tab must focus active xterm')
  assert.equal(h.state.focusedElement, term1)

  // Space on tab 2 also focuses xterm
  await h.pressKeyOnTab(2, ' ')
  assert.equal(term2.focusCount, term2FocusBefore + 1, 'Space on tab must focus xterm')

  // Mouse click on tab 3 still focuses xterm in rAF (existing behavior preserved)
  await h.selectTab(3)
  await h.flushAnimationFrames()
  assert.equal(term3.focusCount, term3FocusBefore + 1, 'mouse click on tab must still focus xterm')

  // Keyboard close of active tab 3 hands focus to adjacent tab 2 and preserves tablist focus across rAF
  const term2FocusBeforeClose = term2.focusCount
  await h.closeTab(3, { keyboard: true })
  await h.flushAnimationFrames()
  assert.equal(h.state.focusedElement, h.state.tabButtons.get(`terminal-tab-${id2}`))
  assert.equal(term2.focusCount, term2FocusBeforeClose, 'keyboard close must not let rAF steal focus to xterm')

  // Close remaining tabs via keyboard -> focus moves to terminal-new button when no sessions remain
  await h.closeTab(2, { keyboard: true })
  await h.flushAnimationFrames()
  assert.equal(h.state.focusedElement, h.state.tabButtons.get(`terminal-tab-${id1}`))

  await h.closeTab(1, { keyboard: true })
  await h.flushAnimationFrames()
  assert.equal(h.state.focusedElement, h.state.newTerminalButton)

  h.unmount()
})
