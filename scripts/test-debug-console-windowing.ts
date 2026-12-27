import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import type ReactType from 'react'

const require = createRequire(import.meta.url)

// Set up JSDOM + manual rAF queue + mock ResizeObserver BEFORE importing stores/components.
const { JSDOM } = require('jsdom') as {
  JSDOM: new (html: string, options?: { url?: string }) => {
    window: Window & typeof globalThis
  }
}

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/',
})

const storageMap = new Map<string, string>()
const mockStorage: Storage = {
  get length() {
    return storageMap.size
  },
  clear() {
    storageMap.clear()
  },
  getItem(key: string) {
    return storageMap.has(key) ? storageMap.get(key)! : null
  },
  key(index: number) {
    return Array.from(storageMap.keys())[index] ?? null
  },
  removeItem(key: string) {
    storageMap.delete(key)
  },
  setItem(key: string, value: string) {
    storageMap.set(key, String(value))
  },
}

let nextRafId = 1
const rafQueue = new Map<number, FrameRequestCallback>()
let rafScheduleCount = 0
let rafCancelCount = 0

const mockRequestAnimationFrame = (cb: FrameRequestCallback): number => {
  rafScheduleCount += 1
  const id = nextRafId++
  rafQueue.set(id, cb)
  return id
}

const mockCancelAnimationFrame = (id: number): void => {
  if (rafQueue.delete(id)) {
    rafCancelCount += 1
  }
}

function flushNextRafFrame(): number {
  const entries = Array.from(rafQueue.entries())
  rafQueue.clear()
  for (const [, cb] of entries) {
    cb(performance.now())
  }
  return entries.length
}

function resetRafStats(): void {
  rafQueue.clear()
  rafScheduleCount = 0
  rafCancelCount = 0
}

type ResizeObserverCallback = (entries: ResizeObserverEntry[], observer: ResizeObserver) => void
const resizeObserverInstances: Array<{
  callback: ResizeObserverCallback
  observed: Set<Element>
  disconnected: boolean
}> = []

class MockResizeObserver {
  private record: {
    callback: ResizeObserverCallback
    observed: Set<Element>
    disconnected: boolean
  }

  constructor(callback: ResizeObserverCallback) {
    this.record = {
      callback,
      observed: new Set(),
      disconnected: false,
    }
    resizeObserverInstances.push(this.record)
  }

  observe(target: Element) {
    this.record.observed.add(target)
  }

  unobserve(target: Element) {
    this.record.observed.delete(target)
  }

  disconnect() {
    this.record.observed.clear()
    this.record.disconnected = true
  }
}

function triggerResizeObservers(target: Element) {
  for (const instance of resizeObserverInstances) {
    if (!instance.disconnected && instance.observed.has(target)) {
      instance.callback([], instance as unknown as ResizeObserver)
    }
  }
}

// Install globals for React + Zustand + DebugConsoleView
Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true })
Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true })
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true })
Object.defineProperty(globalThis, 'HTMLElement', { value: dom.window.HTMLElement, configurable: true })
Object.defineProperty(globalThis, 'HTMLInputElement', { value: dom.window.HTMLInputElement, configurable: true })
Object.defineProperty(globalThis, 'Element', { value: dom.window.Element, configurable: true })
Object.defineProperty(globalThis, 'Node', { value: dom.window.Node, configurable: true })
Object.defineProperty(globalThis, 'Event', { value: dom.window.Event, configurable: true })
Object.defineProperty(globalThis, 'KeyboardEvent', { value: dom.window.KeyboardEvent, configurable: true })
Object.defineProperty(globalThis, 'MouseEvent', { value: dom.window.MouseEvent, configurable: true })
Object.defineProperty(globalThis, 'localStorage', { value: mockStorage, configurable: true })
Object.defineProperty(dom.window, 'localStorage', { value: mockStorage, configurable: true })
Object.defineProperty(globalThis, 'ResizeObserver', { value: MockResizeObserver, configurable: true })
Object.defineProperty(dom.window, 'ResizeObserver', { value: MockResizeObserver, configurable: true })
Object.defineProperty(globalThis, 'requestAnimationFrame', {
  value: mockRequestAnimationFrame,
  configurable: true,
})
Object.defineProperty(globalThis, 'cancelAnimationFrame', {
  value: mockCancelAnimationFrame,
  configurable: true,
})
Object.defineProperty(dom.window, 'requestAnimationFrame', {
  value: mockRequestAnimationFrame,
  configurable: true,
})
Object.defineProperty(dom.window, 'cancelAnimationFrame', {
  value: mockCancelAnimationFrame,
  configurable: true,
})
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

function setNativeInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
}

function getRenderedLogRows(outputEl: HTMLElement): HTMLElement[] {
  return Array.from(outputEl.children).filter(
    (child): child is HTMLElement =>
      child.tagName === 'DIV' && child.getAttribute('aria-hidden') !== 'true',
  )
}

async function main() {
  const React = await import('react')
  const { act } = React
  const { createRoot } = await import('react-dom/client')
  const debugStoreMod = await import('../src/stores/debug.store')
  const platformMod = await import('../src/platform')
  const debugConsolePath = '../src/components/layout/panel/DebugConsoleView'
  const debugConsoleMod = (await import(debugConsolePath)) as {
    DebugConsoleView: ReactType.ComponentType
  }

  const { useDebugStore } = debugStoreMod
  const { desktopApi } = platformMod
  const { DebugConsoleView } = debugConsoleMod

  const origDebugEvaluate = desktopApi.process.debugEvaluate
  const evaluateCalls: Array<{ sessionId: string; expression: string }> = []
  desktopApi.process.debugEvaluate = async (sessionId: string, expression: string, _id: string) => {
    evaluateCalls.push({ sessionId, expression })
    return { success: true }
  }

  const container = document.getElementById('root')!
  const root = createRoot(container)

  try {
    // =========================================================================
    // 1. Empty state renders placeholder message and 0 log rows
    // =========================================================================
    useDebugStore.setState({
      status: 'idle',
      sessionId: null,
      kind: null,
      consoleLines: [],
    })
    resetRafStats()

    act(() => {
      root.render(React.createElement(DebugConsoleView))
    })

    const outputEl = document.querySelector('[data-testid="debug-console-output"]') as HTMLElement | null
    assert.ok(outputEl, 'Expected [data-testid="debug-console-output"] to be mounted')
    assert.ok(outputEl.querySelector('p'), 'Expected empty-state paragraph when consoleLines is empty')
    assert.equal(getRenderedLogRows(outputEl).length, 0, 'Expected 0 log rows when consoleLines is empty')

    // Mock layout metrics on the scroll container so scrollHeight / clientHeight / scrollTop behave realistically.
    let mockClientHeight = 240
    let mockScrollTop = 0
    let scrollHeightReads = 0
    let scrollTopWrites = 0

    Object.defineProperty(outputEl, 'clientHeight', {
      configurable: true,
      get: () => mockClientHeight,
    })
    Object.defineProperty(outputEl, 'scrollHeight', {
      configurable: true,
      get: () => {
        scrollHeightReads += 1
        return useDebugStore.getState().consoleLines.length * 20
      },
    })
    Object.defineProperty(outputEl, 'scrollTop', {
      configurable: true,
      get: () => mockScrollTop,
      set: (value: number) => {
        scrollTopWrites += 1
        const maxScrollTop = Math.max(0, useDebugStore.getState().consoleLines.length * 20 - mockClientHeight)
        mockScrollTop = Math.max(0, Math.min(Number(value), maxScrollTop))
      },
    })

    // Trigger ResizeObserver measurement with mocked 240px viewport
    act(() => {
      triggerResizeObservers(outputEl)
    })

    // =========================================================================
    // 2. Bounded DOM node count with 2,000 consoleLines & rAF-scheduled auto-scroll
    // =========================================================================
    const kinds: Array<'out' | 'err' | 'eval' | 'system'> = ['out', 'err', 'eval', 'system']
    const twoThousandLines = Array.from({ length: 2000 }, (_, i) => ({
      id: `line-${i}`,
      kind: kinds[i % kinds.length],
      text: `Log entry #${i}`,
    }))

    resetRafStats()
    scrollHeightReads = 0
    scrollTopWrites = 0

    act(() => {
      useDebugStore.setState({
        status: 'running',
        sessionId: 'sess-1',
        kind: 'node',
        consoleLines: twoThousandLines,
      })
    })

    // Must NOT synchronously read scrollHeight or write scrollTop during commit
    assert.equal(
      scrollHeightReads,
      0,
      `Expected 0 synchronous scrollHeight reads before rAF (got ${scrollHeightReads})`,
    )
    assert.equal(
      scrollTopWrites,
      0,
      `Expected 0 synchronous scrollTop writes before rAF (got ${scrollTopWrites})`,
    )
    assert.equal(
      rafScheduleCount,
      1,
      `Expected 1 rAF scheduled for auto-scroll when pinned at bottom (got ${rafScheduleCount})`,
    )

    // Mounted DOM row count must be strictly bounded (far below 2,000)
    const rowsBeforeRaf = getRenderedLogRows(outputEl)
    assert.ok(
      rowsBeforeRaf.length > 0 && rowsBeforeRaf.length < 200,
      `Expected bounded DOM row count (< 200) for 2,000 consoleLines, got ${rowsBeforeRaf.length}`,
    )

    // Flush rAF -> scrolls to bottom and renders the tail window
    act(() => {
      flushNextRafFrame()
    })

    const expectedBottomScrollTop = 2000 * 20 - mockClientHeight
    assert.equal(
      mockScrollTop,
      expectedBottomScrollTop,
      `Expected rAF auto-scroll to move scrollTop to bottom (${expectedBottomScrollTop}), got ${mockScrollTop}`,
    )

    const rowsAtBottom = getRenderedLogRows(outputEl)
    assert.ok(
      rowsAtBottom.length > 0 && rowsAtBottom.length < 200,
      `Expected bounded DOM row count (< 200) at bottom, got ${rowsAtBottom.length}`,
    )
    assert.ok(
      rowsAtBottom.some((row) => row.textContent === 'Log entry #1999'),
      'Expected latest log entry (#1999) to be rendered after auto-scroll to bottom',
    )

    // Verify line.kind color classes are preserved on rendered rows
    const errRow = rowsAtBottom.find((row) => row.textContent === 'Log entry #1997')
    const evalRow = rowsAtBottom.find((row) => row.textContent === 'Log entry #1998')
    const sysRow = rowsAtBottom.find((row) => row.textContent === 'Log entry #1999')
    const outRow = rowsAtBottom.find((row) => row.textContent === 'Log entry #1996')
    assert.ok(errRow?.className.includes('text-red-600'), 'Expected err line color class preserved')
    assert.ok(evalRow?.className.includes('text-blue-700'), 'Expected eval line color class preserved')
    assert.ok(sysRow?.className.includes('italic'), 'Expected system line italic class preserved')
    assert.ok(outRow?.className.includes('text-foreground/90'), 'Expected out line color class preserved')

    // =========================================================================
    // 3. Scrolling up preserves scroll offset during incoming logs
    // =========================================================================
    mockScrollTop = 400 // Line ~20, well above bottom (distance >> 24px)
    act(() => {
      outputEl.dispatchEvent(new dom.window.Event('scroll'))
    })

    const rowsScrolledUp = getRenderedLogRows(outputEl)
    assert.ok(
      rowsScrolledUp.length > 0 && rowsScrolledUp.length < 200,
      `Expected bounded DOM rows while scrolled up, got ${rowsScrolledUp.length}`,
    )
    assert.ok(
      rowsScrolledUp.some((row) => row.textContent === 'Log entry #20'),
      'Expected visible window to include Log entry #20 at scrollTop=400',
    )

    resetRafStats()
    scrollTopWrites = 0
    act(() => {
      for (let i = 0; i < 25; i += 1) {
        useDebugStore.getState().addConsoleLine({ kind: 'out', text: `Incoming scrolled-up #${i}` })
      }
    })
    act(() => {
      flushNextRafFrame()
    })

    assert.equal(
      mockScrollTop,
      400,
      `Expected scrollTop to stay at 400 while scrolled up during incoming logs, got ${mockScrollTop}`,
    )
    assert.equal(
      scrollTopWrites,
      0,
      `Expected 0 programmatic scrollTop writes while scrolled up, got ${scrollTopWrites}`,
    )

    // =========================================================================
    // 4. Scrolling back within 24px of bottom resumes auto-scroll
    // =========================================================================
    const nearBottomScrollTop = 2000 * 20 - mockClientHeight - 20 // 20px from bottom <= 24px threshold
    mockScrollTop = nearBottomScrollTop
    act(() => {
      outputEl.dispatchEvent(new dom.window.Event('scroll'))
    })

    resetRafStats()
    act(() => {
      useDebugStore.getState().addConsoleLine({ kind: 'out', text: 'Resumed bottom log' })
    })
    assert.equal(
      rafScheduleCount,
      1,
      'Expected rAF auto-scroll to resume once user scrolls back within 24px of bottom',
    )
    act(() => {
      flushNextRafFrame()
    })
    assert.equal(
      mockScrollTop,
      2000 * 20 - mockClientHeight,
      'Expected auto-scroll to snap back to bottom after scrolling near bottom',
    )
    assert.ok(
      getRenderedLogRows(outputEl).some((row) => row.textContent === 'Resumed bottom log'),
      'Expected new bottom log to be visible after auto-scroll resumes',
    )

    // =========================================================================
    // 5. Submitting an expression in evaluate() re-pins and auto-scrolls to bottom
    // =========================================================================
    mockScrollTop = 200
    act(() => {
      outputEl.dispatchEvent(new dom.window.Event('scroll'))
    })

    const inputEl = document.querySelector('input') as HTMLInputElement | null
    assert.ok(inputEl, 'Expected debug console expression input to be mounted')

    resetRafStats()
    act(() => {
      setNativeInputValue(inputEl, '1 + 1')
    })
    act(() => {
      inputEl.dispatchEvent(
        new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      )
    })

    assert.equal(evaluateCalls.length, 1, 'Expected desktopApi.process.debugEvaluate to be called')
    assert.equal(evaluateCalls[0].expression, '1 + 1')
    assert.ok(rafScheduleCount >= 1, 'Expected evaluate() to re-pin and schedule rAF auto-scroll')

    act(() => {
      flushNextRafFrame()
    })
    assert.equal(
      mockScrollTop,
      2000 * 20 - mockClientHeight,
      'Expected evaluate() to scroll back to bottom even when user was scrolled up',
    )
    assert.ok(
      getRenderedLogRows(outputEl).some((row) => row.textContent === '> 1 + 1'),
      'Expected evaluated expression echo line to be visible at bottom',
    )

    // =========================================================================
    // 6. Clearing consoleLines resets scrollTop to 0 and re-pins to bottom
    // =========================================================================
    mockScrollTop = 600
    act(() => {
      outputEl.dispatchEvent(new dom.window.Event('scroll'))
    })

    act(() => {
      useDebugStore.getState().clearConsole()
    })
    assert.equal(mockScrollTop, 0, 'Expected clearConsole() to reset scrollTop to 0')
    assert.ok(outputEl.querySelector('p'), 'Expected empty-state message after clearConsole()')
    assert.equal(getRenderedLogRows(outputEl).length, 0, 'Expected 0 log rows after clearConsole()')

    // Appending after clear should auto-scroll again because clear re-pinned to bottom
    resetRafStats()
    act(() => {
      for (let i = 0; i < 40; i += 1) {
        useDebugStore.getState().addConsoleLine({ kind: 'out', text: `After clear #${i}` })
      }
    })
    assert.ok(rafScheduleCount >= 1, 'Expected auto-scroll to be re-pinned after clearConsole()')
    act(() => {
      flushNextRafFrame()
    })
    assert.equal(
      mockScrollTop,
      40 * 20 - mockClientHeight,
      'Expected scrollTop to move to bottom for new logs after clearConsole()',
    )

    // =========================================================================
    // 7. ResizeObserver updates viewport height and adjusts rendered window
    // =========================================================================
    act(() => {
      useDebugStore.setState({ consoleLines: twoThousandLines })
    })
    act(() => {
      flushNextRafFrame()
    })
    const rowsSmallViewport = getRenderedLogRows(outputEl).length

    mockClientHeight = 600
    act(() => {
      triggerResizeObservers(outputEl)
    })
    const rowsLargeViewport = getRenderedLogRows(outputEl).length
    assert.ok(
      rowsLargeViewport > rowsSmallViewport,
      `Expected larger viewport (600px) to render more rows than 240px (${rowsLargeViewport} vs ${rowsSmallViewport})`,
    )
    assert.ok(
      rowsLargeViewport < 200,
      `Expected row count to remain bounded (< 200) at 600px viewport, got ${rowsLargeViewport}`,
    )

    console.log('PASS  debug console windowing, rAF auto-scroll gating, eval re-pin, and clear reset')
  } finally {
    desktopApi.process.debugEvaluate = origDebugEvaluate
    act(() => {
      root.unmount()
    })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
