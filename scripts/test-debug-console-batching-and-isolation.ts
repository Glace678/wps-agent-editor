import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'

// 1. Set up JSDOM and React DevTools hook BEFORE importing React / ReactDOM / components.
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://127.0.0.1/',
})

const { window: jsdomWindow } = dom

Object.defineProperty(globalThis, 'window', { value: jsdomWindow, configurable: true, writable: true })
Object.defineProperty(globalThis, 'document', { value: jsdomWindow.document, configurable: true, writable: true })
Object.defineProperty(globalThis, 'navigator', { value: jsdomWindow.navigator, configurable: true, writable: true })
Object.defineProperty(globalThis, 'HTMLElement', { value: jsdomWindow.HTMLElement, configurable: true, writable: true })
Object.defineProperty(globalThis, 'HTMLInputElement', { value: jsdomWindow.HTMLInputElement, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Element', { value: jsdomWindow.Element, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Node', { value: jsdomWindow.Node, configurable: true, writable: true })
Object.defineProperty(globalThis, 'Event', { value: jsdomWindow.Event, configurable: true, writable: true })
Object.defineProperty(globalThis, 'KeyboardEvent', { value: jsdomWindow.KeyboardEvent, configurable: true, writable: true })
Object.defineProperty(globalThis, 'MouseEvent', { value: jsdomWindow.MouseEvent, configurable: true, writable: true })
Object.defineProperty(globalThis, 'CustomEvent', { value: jsdomWindow.CustomEvent, configurable: true, writable: true })
Object.defineProperty(globalThis, 'localStorage', { value: jsdomWindow.localStorage, configurable: true, writable: true })
Object.defineProperty(globalThis, 'getComputedStyle', { value: jsdomWindow.getComputedStyle.bind(jsdomWindow), configurable: true, writable: true })
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true, writable: true })

// Controlled requestAnimationFrame queue
let nextRafId = 1
const pendingRafs = new Map<number, FrameRequestCallback>()
let rafScheduledCount = 0
let rafCanceledCount = 0

const mockRaf = (cb: FrameRequestCallback): number => {
  const id = nextRafId++
  rafScheduledCount += 1
  pendingRafs.set(id, cb)
  return id
}
const mockCancelRaf = (id: number): void => {
  if (pendingRafs.delete(id)) {
    rafCanceledCount += 1
  }
}

function installMockRaf() {
  Object.defineProperty(globalThis, 'requestAnimationFrame', { value: mockRaf, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: mockCancelRaf, configurable: true, writable: true })
  Object.defineProperty(jsdomWindow, 'requestAnimationFrame', { value: mockRaf, configurable: true, writable: true })
  Object.defineProperty(jsdomWindow, 'cancelAnimationFrame', { value: mockCancelRaf, configurable: true, writable: true })
}

function uninstallMockRaf() {
  Object.defineProperty(globalThis, 'requestAnimationFrame', { value: undefined, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: undefined, configurable: true, writable: true })
  Object.defineProperty(jsdomWindow, 'requestAnimationFrame', { value: undefined, configurable: true, writable: true })
  Object.defineProperty(jsdomWindow, 'cancelAnimationFrame', { value: undefined, configurable: true, writable: true })
}

function flushAnimationFrames() {
  const callbacks = [...pendingRafs.values()]
  pendingRafs.clear()
  for (const cb of callbacks) cb(16)
}

installMockRaf()

// Install React DevTools fiber commit hook to count component renders accurately
interface FiberNode {
  type: unknown
  flags: number
  actualStartTime?: number
  alternate: FiberNode | null
  child: FiberNode | null
  sibling: FiberNode | null
}

let trackingRenders = false
const renderCounts: Record<string, number> = {}
const lastRenderedStartTime = new WeakMap<FiberNode, number>()

function getFiberName(fiber: FiberNode): string | null {
  const t = fiber.type as Record<string, unknown> | ((...args: unknown[]) => unknown) | string | null
  if (!t || typeof t === 'string') return null
  if (typeof t === 'function') return (t as { displayName?: string; name?: string }).displayName || t.name || null
  if (typeof t === 'object') {
    if (typeof t.displayName === 'string') return t.displayName
    const inner = (t.type ?? t.render) as { displayName?: string; name?: string } | undefined
    if (inner) return inner.displayName || inner.name || null
  }
  return null
}

function walkFiber(fiber: FiberNode | null, countThisCommit: boolean) {
  if (!fiber) return
  const startTime = typeof fiber.actualStartTime === 'number' ? fiber.actualStartTime : -1
  const renderedNow = (fiber.flags & 1) !== 0 && startTime >= 0 && lastRenderedStartTime.get(fiber) !== startTime
  if (renderedNow) {
    lastRenderedStartTime.set(fiber, startTime)
    if (countThisCommit) {
      const name = getFiberName(fiber)
      if (name) {
        renderCounts[name] = (renderCounts[name] ?? 0) + 1
      }
    }
  }
  walkFiber(fiber.child, countThisCommit)
  walkFiber(fiber.sibling, countThisCommit)
}

function resetRenderCounts() {
  for (const key of Object.keys(renderCounts)) delete renderCounts[key]
}

Object.defineProperty(globalThis, '__REACT_DEVTOOLS_GLOBAL_HOOK__', {
  value: {
    supportsFiber: true,
    renderers: new Map(),
    inject(renderer: unknown) {
      const id = this.renderers.size + 1
      this.renderers.set(id, renderer)
      return id
    },
    onCommitFiberRoot(_id: number, root: { current: FiberNode }) {
      walkFiber(root.current, trackingRenders)
    },
    onCommitFiberUnmount() {},
  },
  configurable: true,
  writable: true,
})

async function main() {
  const React = await import('react')
  const { act } = React
  const { createRoot } = await import('react-dom/client')
  const debugStorePath = '../src/stores/debug.store'
  const debugConsolePath = '../src/components/layout/panel/DebugConsoleView'
  const { useDebugStore, handleDebugEvent } = await import(debugStorePath) as typeof import('../src/stores/debug.store')
  const { DebugConsoleView } = await import(debugConsolePath)

  // =========================================================================
  // 1. Frame-level batching of 1000 output events across 20 frames
  // =========================================================================
  useDebugStore.getState().endSession()
  useDebugStore.getState().clearConsole()
  assert.equal(useDebugStore.getState().beginSession('batch-s1', '/app/main.js'), true)
  useDebugStore.getState().finishStarting('batch-s1', { ok: true, kind: 'node' })

  // Pre-fill 1500 lines so the 2000-line cap is exercised
  const seedLines = Array.from({ length: 1500 }, (_, i) => ({
    id: `seed-${i}`,
    kind: 'out' as const,
    text: `seed-${i}`,
  }))
  useDebugStore.setState({ consoleLines: seedLines })

  let notifications = 0
  const unsub = useDebugStore.subscribe(() => {
    notifications += 1
  })

  for (let frame = 0; frame < 20; frame++) {
    for (let j = 0; j < 50; j++) {
      const idx = frame * 50 + j
      handleDebugEvent('batch-s1', {
        event: 'output',
        kind: idx % 5 === 0 ? 'stderr' : 'stdout',
        text: `line-${idx}`,
      })
    }
    flushAnimationFrames()
  }
  unsub()

  assert.equal(notifications, 20, `Expected 20 store notifications for 1000 events across 20 frames, got ${notifications}`)
  const linesAfterBatch = useDebugStore.getState().consoleLines
  assert.equal(linesAfterBatch.length, 2000, 'Expected exact 2000-line cap')
  assert.equal(linesAfterBatch[0]?.text, 'seed-500')
  assert.equal(linesAfterBatch[999]?.text, 'seed-1499')
  assert.equal(linesAfterBatch[1000]?.text, 'line-0')
  assert.equal(linesAfterBatch[1000]?.kind, 'err')
  assert.equal(linesAfterBatch[1999]?.text, 'line-999')
  assert.equal(linesAfterBatch[1999]?.kind, 'out')

  // =========================================================================
  // 2. Non-browser microtask fallback when requestAnimationFrame is undefined
  // =========================================================================
  uninstallMockRaf()
  useDebugStore.getState().clearConsole()
  let microtaskNotifications = 0
  const unsubMicro = useDebugStore.subscribe(() => {
    microtaskNotifications += 1
  })
  for (let i = 0; i < 100; i++) {
    handleDebugEvent('batch-s1', { event: 'output', kind: 'stdout', text: `micro-${i}` })
  }
  assert.equal(microtaskNotifications, 0, 'Expected 0 synchronous notifications before microtask flush')
  await new Promise<void>((resolve) => queueMicrotask(resolve))
  unsubMicro()
  assert.equal(microtaskNotifications, 1, 'Expected 1 notification after microtask flush')
  assert.equal(useDebugStore.getState().consoleLines.length, 100)
  assert.equal(useDebugStore.getState().consoleLines[0]?.text, 'micro-0')
  assert.equal(useDebugStore.getState().consoleLines[99]?.text, 'micro-99')
  installMockRaf()

  // =========================================================================
  // 3. Strict ordering across output, eval-result, error, paused, and exit
  // =========================================================================
  useDebugStore.getState().clearConsole()
  handleDebugEvent('batch-s1', { event: 'output', kind: 'stdout', text: 'out-1' })
  handleDebugEvent('batch-s1', { event: 'output', kind: 'stderr', text: 'err-1' })
  handleDebugEvent('batch-s1', { event: 'eval-result', id: 'e1', result: '42' })
  handleDebugEvent('batch-s1', { event: 'output', kind: 'stdout', text: 'out-2' })
  handleDebugEvent('batch-s1', { event: 'error', message: 'boom' })
  handleDebugEvent('batch-s1', { event: 'output', kind: 'stdout', text: 'out-3' })
  handleDebugEvent('batch-s1', { event: 'exit', code: 0 })
  // Flushing any leftover animation frames must not duplicate or append anything
  flushAnimationFrames()

  const ordered = useDebugStore.getState().consoleLines.map((l) => [l.kind, l.text])
  assert.deepEqual(ordered, [
    ['out', 'out-1'],
    ['err', 'err-1'],
    ['eval', '42'],
    ['out', 'out-2'],
    ['err', 'boom'],
    ['out', 'out-3'],
    ['system', '调试会话已结束。'],
  ])
  assert.equal(useDebugStore.getState().status, 'idle')

  // =========================================================================
  // 4. Zero stale buffer leakage across clearConsole and beginSession
  // =========================================================================
  assert.equal(useDebugStore.getState().beginSession('leak-s1', '/app/a.js'), true)
  useDebugStore.getState().finishStarting('leak-s1', { ok: true, kind: 'node' })
  handleDebugEvent('leak-s1', { event: 'output', kind: 'stdout', text: 'should-be-cleared' })
  useDebugStore.getState().clearConsole()
  flushAnimationFrames()
  assert.deepEqual(useDebugStore.getState().consoleLines, [], 'Buffered output must not reappear after clearConsole()')

  // Pending output from old session must not leak into new session
  handleDebugEvent('leak-s1', { event: 'output', kind: 'stdout', text: 'old-session-line' })
  useDebugStore.getState().endSession()
  assert.equal(useDebugStore.getState().consoleLines.length, 1)
  assert.equal(useDebugStore.getState().consoleLines[0]?.text, 'old-session-line')
  assert.equal(useDebugStore.getState().beginSession('leak-s2', '/app/b.js'), true)
  useDebugStore.getState().finishStarting('leak-s2', { ok: true, kind: 'node' })
  flushAnimationFrames()
  assert.deepEqual(useDebugStore.getState().consoleLines, [], 'New session must start with empty console and no leaked buffer')

  // =========================================================================
  // 5. Exact 2000-line ceiling on single-burst overflow and exit
  // =========================================================================
  for (let i = 0; i < 2500; i++) {
    handleDebugEvent('leak-s2', { event: 'output', kind: 'stdout', text: `burst-${i}` })
  }
  flushAnimationFrames()
  assert.equal(useDebugStore.getState().consoleLines.length, 2000)
  assert.equal(useDebugStore.getState().consoleLines[0]?.text, 'burst-500')
  assert.equal(useDebugStore.getState().consoleLines[1999]?.text, 'burst-2499')

  handleDebugEvent('leak-s2', { event: 'exit', code: 0 })
  assert.equal(useDebugStore.getState().consoleLines.length, 2000, 'Exit message must preserve 2000-line cap')
  assert.equal(useDebugStore.getState().consoleLines[0]?.text, 'burst-501')
  assert.equal(useDebugStore.getState().consoleLines[1999]?.text, '调试会话已结束。')

  // =========================================================================
  // 6. DebugConsoleView REPL input render isolation with 2000 lines
  // =========================================================================
  const twoThousandLines = Array.from({ length: 2000 }, (_, i) => ({
    id: `ui-line-${i}`,
    kind: (i % 4 === 0 ? 'err' : i % 4 === 1 ? 'eval' : 'out') as 'err' | 'eval' | 'out',
    text: `Console output line #${i} with long wrapped content`,
  }))

  useDebugStore.setState({
    sessionId: 'ui-session',
    pendingStartId: null,
    status: 'paused',
    kind: 'node',
    sessionFile: '/app/demo.js',
    currentFile: '/app/demo.js',
    currentLine: 12,
    frames: [{ index: 0, name: 'main', file: '/app/demo.js', line: 12, column: 1 }],
    variables: [{ name: 'count', value: '42' }],
    breakpoints: { '/app/demo.js': [12, 24] },
    consoleLines: twoThousandLines,
    statusMessage: '已暂停',
  })

  const container = document.getElementById('root')!
  const root = createRoot(container)
  act(() => {
    root.render(React.createElement(DebugConsoleView))
  })
  flushAnimationFrames()

  const sidebarEl = document.querySelector('[data-testid="debug-panel-sidebar"]')
  const outputEl = document.querySelector('[data-testid="debug-console-output"]') as HTMLDivElement | null
  const inputEl = document.querySelector('input') as HTMLInputElement | null
  assert.ok(sidebarEl, 'Expected [data-testid="debug-panel-sidebar"] to be rendered')
  assert.ok(outputEl, 'Expected [data-testid="debug-console-output"] to be rendered')
  assert.ok(inputEl, 'Expected REPL input element to be rendered')
  assert.equal(useDebugStore.getState().consoleLines.length, 2000, 'Expected 2000 console lines in store')
  const renderedRows = Array.from(outputEl.children).filter(
    (child) => child.getAttribute('aria-hidden') !== 'true',
  )
  assert.ok(
    renderedRows.length > 0 && renderedRows.length < 2000,
    `Expected windowed DOM row count (< 2000) for 2000 console lines, got ${renderedRows.length}`,
  )
  assert.ok(
    renderedRows[0]?.className.includes('whitespace-pre-wrap') &&
      renderedRows[0]?.className.includes('break-all'),
    'Expected wrapped multi-line classes (whitespace-pre-wrap break-all) on console rows',
  )

  // Type 10 characters into the REPL input and verify 0 re-renders of log rows & sidebar
  const nativeInputSetter = Object.getOwnPropertyDescriptor(jsdomWindow.HTMLInputElement.prototype, 'value')!.set!
  resetRenderCounts()
  trackingRenders = true

  const typed = '1 + 2 * 30'
  for (let i = 1; i <= typed.length; i++) {
    act(() => {
      nativeInputSetter.call(inputEl, typed.slice(0, i))
      inputEl.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  trackingRenders = false

  assert.equal(inputEl.value, typed, 'Expected REPL input value to reflect typed expression')
  assert.equal(renderCounts['DebugReplInput'], typed.length, `Expected ${typed.length} renders of DebugReplInput, got ${renderCounts['DebugReplInput']}`)
  assert.equal(renderCounts['DebugConsoleLineRow'] ?? 0, 0, `Expected 0 DebugConsoleLineRow re-renders while typing, got ${renderCounts['DebugConsoleLineRow']}`)
  assert.equal(renderCounts['DebugConsoleOutput'] ?? 0, 0, `Expected 0 DebugConsoleOutput re-renders while typing, got ${renderCounts['DebugConsoleOutput']}`)
  assert.equal(renderCounts['DebugSidebar'] ?? 0, 0, `Expected 0 DebugSidebar re-renders while typing, got ${renderCounts['DebugSidebar']}`)
  assert.equal(renderCounts['DebugConsoleView'] ?? 0, 0, `Expected 0 DebugConsoleView re-renders while typing, got ${renderCounts['DebugConsoleView']}`)

  // =========================================================================
  // 7. Coalesced rAF auto-scroll & pause when user scrolls away from bottom
  // =========================================================================
  let mockScrollHeight = 2000
  const mockClientHeight = 300
  let mockScrollTop = 1700
  let scrollHeightReads = 0

  Object.defineProperty(outputEl, 'scrollHeight', {
    configurable: true,
    get() {
      scrollHeightReads += 1
      return mockScrollHeight
    },
  })
  Object.defineProperty(outputEl, 'clientHeight', {
    configurable: true,
    get() {
      return mockClientHeight
    },
  })
  Object.defineProperty(outputEl, 'scrollTop', {
    configurable: true,
    get() {
      return mockScrollTop
    },
    set(val: number) {
      mockScrollTop = val
    },
  })

  // Multiple consoleLines updates before rAF should coalesce into 1 rAF and 0 sync scrollHeight reads
  pendingRafs.clear()
  rafScheduledCount = 0
  scrollHeightReads = 0
  mockScrollHeight = 2200

  act(() => {
    useDebugStore.getState().addConsoleLine({ kind: 'out', text: 'scroll-1' })
  })
  act(() => {
    useDebugStore.getState().addConsoleLine({ kind: 'out', text: 'scroll-2' })
  })
  act(() => {
    useDebugStore.getState().addConsoleLine({ kind: 'out', text: 'scroll-3' })
  })

  assert.equal(scrollHeightReads, 0, 'Expected 0 synchronous scrollHeight reads before rAF')
  assert.equal(rafScheduledCount, 1, `Expected 3 updates to coalesce into 1 rAF callback, got ${rafScheduledCount}`)

  flushAnimationFrames()
  assert.equal(mockScrollTop, 2200, 'Expected coalesced rAF callback to scroll to bottom')

  // User scrolls up away from bottom -> auto-scroll pauses
  mockScrollTop = 400
  act(() => {
    outputEl.dispatchEvent(new Event('scroll'))
  })
  rafScheduledCount = 0
  mockScrollHeight = 2600
  act(() => {
    useDebugStore.getState().addConsoleLine({ kind: 'out', text: 'while-scrolled-up' })
  })
  flushAnimationFrames()
  assert.equal(rafScheduledCount, 0, 'Expected no auto-scroll rAF scheduled while user is scrolled away from bottom')
  assert.equal(mockScrollTop, 400, 'Expected scrollTop to stay paused at user position')

  // User scrolls back to bottom -> auto-scroll resumes
  mockScrollTop = 2300 // 2600 - 2300 - 300 = 0 <= 8
  act(() => {
    outputEl.dispatchEvent(new Event('scroll'))
  })
  mockScrollHeight = 2800
  act(() => {
    useDebugStore.getState().addConsoleLine({ kind: 'out', text: 'resumed-bottom' })
  })
  flushAnimationFrames()
  assert.equal(mockScrollTop, 2800, 'Expected auto-scroll to resume after scrolling back to bottom')

  act(() => {
    root.unmount()
  })

  console.log('PASS test-debug-console-batching-and-isolation')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
