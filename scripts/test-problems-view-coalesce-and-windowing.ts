/**
 * Regression tests & micro-benchmark for ProblemsView:
 * 1. Tab-switch persistence: switching currentFile 5 times invokes loadMonaco
 *    and onDidChangeMarkers once and updates target file markers immediately.
 * 2. Marker burst coalescing & resource filtering: 50 onDidChangeMarkers events
 *    in one frame invoke getModelMarkers once; non-active resource events invoke
 *    getModelMarkers 0 times; pending rAF is cancelled on hide and unmount.
 * 3. Windowed rendering for 1000 markers: mounted row buttons stay bounded to
 *    visible window + overscan, onCountChange reports 1000, severity ordering
 *    is preserved, scrolling updates visible rows, and clicks call navigateToLine
 *    with exact line, column, and active file.
 * 4. 7-trial micro-benchmark comparing 1000-marker burst refresh + render latency
 *    against an unwindowed synchronous baseline.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import React, { Profiler, act } from 'react'
import { createRoot } from 'react-dom/client'

const require = createRequire(import.meta.url)

const { JSDOM } = require('jsdom') as {
  JSDOM: new (html: string, options?: { url?: string }) => {
    window: Window & typeof globalThis
  }
}

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/',
})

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
  if (rafQueue.has(id)) {
    rafCancelCount += 1
    rafQueue.delete(id)
  }
}

function flushRaf(): number {
  const entries = Array.from(rafQueue.entries())
  rafQueue.clear()
  for (const [, cb] of entries) {
    cb(performance.now())
  }
  return entries.length
}

function resetRaf(): void {
  rafQueue.clear()
  rafScheduleCount = 0
  rafCancelCount = 0
}

let visibilityStateValue: DocumentVisibilityState = 'visible'

Object.defineProperty(dom.window.document, 'visibilityState', {
  configurable: true,
  get: () => visibilityStateValue,
})

Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true })
Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true })
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true })
Object.defineProperty(globalThis, 'HTMLElement', { value: dom.window.HTMLElement, configurable: true })
Object.defineProperty(globalThis, 'Event', { value: dom.window.Event, configurable: true })
Object.defineProperty(globalThis, 'Node', { value: dom.window.Node, configurable: true })
Object.defineProperty(globalThis, 'requestAnimationFrame', { value: mockRequestAnimationFrame, configurable: true })
Object.defineProperty(globalThis, 'cancelAnimationFrame', { value: mockCancelAnimationFrame, configurable: true })
Object.defineProperty(dom.window, 'requestAnimationFrame', { value: mockRequestAnimationFrame, configurable: true })
Object.defineProperty(dom.window, 'cancelAnimationFrame', { value: mockCancelAnimationFrame, configurable: true })
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

function setVisibility(state: DocumentVisibilityState) {
  visibilityStateValue = state
  dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'))
}

async function flushMicrotasks(ticks = 5) {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve()
  }
}

type MarkerEntry = {
  resource: { path: string; toString: () => string }
  severity: number
  startLineNumber: number
  startColumn: number
  message: string
  source?: string
}

function normalizeMockPath(p: string): string {
  const replaced = p.replace(/\\/g, '/')
  if (/^[A-Za-z]:\//.test(replaced)) {
    return `/${replaced[0].toLowerCase()}${replaced.slice(1)}`
  }
  return replaced.startsWith('/') ? replaced : `/${replaced}`
}

function createMockMonaco(getMarkers: () => readonly MarkerEntry[]) {
  const listeners = new Set<(resources: readonly unknown[]) => void>()
  let getModelMarkersCalls = 0
  let onDidChangeMarkersCalls = 0
  let disposeCalls = 0

  const monacoModule = {
    editor: {
      getModelMarkers: () => {
        getModelMarkersCalls += 1
        return getMarkers()
      },
      onDidChangeMarkers: (listener: (resources: readonly unknown[]) => void) => {
        onDidChangeMarkersCalls += 1
        listeners.add(listener)
        return {
          dispose: () => {
            disposeCalls += 1
            listeners.delete(listener)
          },
        }
      },
    },
    Uri: {
      file: (p: string) => ({ path: normalizeMockPath(p) }),
    },
  }

  return {
    monacoModule,
    listeners,
    emit(resources: readonly unknown[]) {
      for (const listener of listeners) {
        listener(resources)
      }
    },
    getStats: () => ({
      getModelMarkersCalls,
      onDidChangeMarkersCalls,
      disposeCalls,
      activeListeners: listeners.size,
    }),
    resetMarkerCalls: () => {
      getModelMarkersCalls = 0
    },
  }
}

function percentile(sortedValues: number[], p: number): number {
  if (sortedValues.length === 0) return 0
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1),
  )
  return sortedValues[idx]
}

async function main() {
  const problemsViewPath = '../src/components/layout/panel/ProblemsView'
  const { ProblemsView } = (await import(problemsViewPath)) as {
    ProblemsView: React.ComponentType<{
      onCountChange: (count: number) => void
      loadMonaco?: () => Promise<unknown>
      retryDelayMs?: number
    }>
  }
  const { useEditorStore } = await import('../src/stores/editor.store')
  const { usePanelStore } = await import('../src/stores/panel.store')

  // =========================================================================
  // 1. Tab-switch persistence: 5 currentFile switches -> 1 loadMonaco,
  //    1 onDidChangeMarkers, immediate target file marker display
  // =========================================================================
  const files = [
    '/workspace/src/file-0.ts',
    '/workspace/src/file-1.ts',
    '/workspace/src/file-2.ts',
    '/workspace/src/file-3.ts',
    '/workspace/src/file-4.ts',
    '/workspace/src/file-5.ts',
  ]
  let markers: MarkerEntry[] = files.map((file, index) => ({
    resource: { path: file, toString: () => `file://${file}` },
    severity: 8,
    startLineNumber: index + 10,
    startColumn: index + 1,
    message: `Diagnostic in file-${index}`,
    source: 'ts',
  }))

  let loadCalls = 0
  const mock = createMockMonaco(() => markers)
  const loadMonaco = async () => {
    loadCalls += 1
    return mock.monacoModule
  }

  visibilityStateValue = 'visible'
  resetRaf()
  useEditorStore.setState({ currentFile: files[0] })

  const container = document.getElementById('root')!
  container.innerHTML = ''
  const root = createRoot(container)
  let latestCount = -1

  await act(async () => {
    root.render(
      React.createElement(ProblemsView, {
        onCountChange: (c: number) => {
          latestCount = c
        },
        loadMonaco,
      }),
    )
    await flushMicrotasks()
  })

  assert.equal(loadCalls, 1, 'Initial mount should invoke loadMonaco once')
  assert.equal(mock.getStats().onDidChangeMarkersCalls, 1, 'Initial mount should subscribe once')
  assert.ok(container.textContent?.includes('Diagnostic in file-0'), 'Should render file-0 marker')
  assert.equal(latestCount, 1)

  for (let i = 1; i <= 5; i += 1) {
    await act(async () => {
      useEditorStore.setState({ currentFile: files[i] })
      await flushMicrotasks(2)
    })
    assert.ok(
      container.textContent?.includes(`Diagnostic in file-${i}`),
      `Switching to file-${i} should immediately display its marker`,
    )
    assert.ok(
      !container.textContent?.includes(`Diagnostic in file-${i - 1}`),
      `Switching to file-${i} should not show previous file marker`,
    )
  }

  assert.equal(loadCalls, 1, 'Switching currentFile 5 times must invoke loadMonaco only 1 time')
  assert.equal(
    mock.getStats().onDidChangeMarkersCalls,
    1,
    'Switching currentFile 5 times must invoke onDidChangeMarkers only 1 time',
  )
  assert.equal(mock.getStats().disposeCalls, 0, 'Tab switches must not dispose the marker subscription')

  // =========================================================================
  // 2. Marker burst coalescing & resource filtering
  // =========================================================================
  const activeFile = files[5]
  const activeUri = { path: activeFile, toString: () => `file://${activeFile}` }
  const unrelatedUri = { path: '/workspace/src/unrelated.ts', toString: () => 'file:///workspace/src/unrelated.ts' }

  // 2a. Non-active resource events invoke getModelMarkers 0 times
  mock.resetMarkerCalls()
  resetRaf()
  await act(async () => {
    for (let i = 0; i < 20; i += 1) {
      mock.emit([unrelatedUri])
    }
    mock.emit([])
    flushRaf()
    await flushMicrotasks(2)
  })
  assert.equal(
    mock.getStats().getModelMarkersCalls,
    0,
    'Events for non-active resources must invoke getModelMarkers 0 times',
  )
  assert.equal(rafScheduleCount, 0, 'Non-active resource events must schedule 0 animation frames')

  // 2b. 50 marker events for active resource in the same frame -> 1 getModelMarkers scan
  mock.resetMarkerCalls()
  resetRaf()
  await act(async () => {
    for (let i = 1; i <= 50; i += 1) {
      markers = [
        {
          resource: activeUri,
          severity: 8,
          startLineNumber: i,
          startColumn: 2,
          message: `Burst diagnostic #${i}`,
          source: 'ts',
        },
      ]
      mock.emit([activeUri])
    }
  })
  assert.equal(
    mock.getStats().getModelMarkersCalls,
    0,
    'Burst events must not synchronously scan markers before animation frame',
  )
  assert.equal(rafScheduleCount, 1, '50 events in one frame must schedule exactly 1 rAF')

  await act(async () => {
    flushRaf()
    await flushMicrotasks(2)
  })
  assert.equal(
    mock.getStats().getModelMarkersCalls,
    1,
    '50 events in one frame must coalesce into exactly 1 getModelMarkers call',
  )
  assert.ok(container.textContent?.includes('Burst diagnostic #50'), 'Coalesced refresh must render latest marker')

  // 2c. Windows-style path normalization in resource matching
  const winFile = 'C:\\workspace\\win-app.ts'
  const winNormalized = '/c:/workspace/win-app.ts'
  markers = [
    {
      resource: { path: winNormalized, toString: () => `file://${winNormalized}` },
      severity: 4,
      startLineNumber: 7,
      startColumn: 3,
      message: 'Windows normalized warning',
      source: 'ts',
    },
  ]
  await act(async () => {
    useEditorStore.setState({ currentFile: winFile })
    await flushMicrotasks(2)
  })
  assert.ok(container.textContent?.includes('Windows normalized warning'))

  mock.resetMarkerCalls()
  resetRaf()
  markers = [
    {
      resource: { path: winNormalized, toString: () => `file://${winNormalized}` },
      severity: 8,
      startLineNumber: 8,
      startColumn: 1,
      message: 'Windows burst update',
      source: 'ts',
    },
  ]
  await act(async () => {
    mock.emit([{ path: winNormalized }])
    flushRaf()
    await flushMicrotasks(2)
  })
  assert.equal(mock.getStats().getModelMarkersCalls, 1, 'Normalized Windows URI must match active Windows file')
  assert.ok(container.textContent?.includes('Windows burst update'))

  // 2d. Pending rAF is cancelled when document becomes hidden
  mock.resetMarkerCalls()
  resetRaf()
  await act(async () => {
    mock.emit([{ path: winNormalized }])
  })
  assert.equal(rafQueue.size, 1, 'Expected 1 pending rAF before hide')
  await act(async () => {
    setVisibility('hidden')
    flushRaf()
    await flushMicrotasks(2)
  })
  assert.equal(rafCancelCount, 1, 'Hiding document must cancel pending rAF')
  assert.equal(mock.getStats().getModelMarkersCalls, 0, 'Hidden transition must not run cancelled rAF scan')

  // Restore visible
  await act(async () => {
    setVisibility('visible')
    await flushMicrotasks(2)
  })

  // 2e. When currentFile is null, events for any resource still trigger refresh
  await act(async () => {
    useEditorStore.setState({ currentFile: null })
    await flushMicrotasks(2)
  })
  mock.resetMarkerCalls()
  resetRaf()
  await act(async () => {
    mock.emit([unrelatedUri])
    flushRaf()
    await flushMicrotasks(2)
  })
  assert.equal(
    mock.getStats().getModelMarkersCalls,
    1,
    'When currentFile is null, marker events must still refresh',
  )

  // =========================================================================
  // 3. Large list windowing (1000 markers): bounded DOM rows, exact count,
  //    severity ordering, scrolling, and click navigation
  // =========================================================================
  const largeFile = '/workspace/src/large.ts'
  const largeUri = { path: largeFile, toString: () => `file://${largeFile}` }
  const largeMarkers: MarkerEntry[] = []
  for (let i = 0; i < 1000; i += 1) {
    // Mix severities: 334 errors (8), 333 warnings (4), 333 info (2)
    const severity = i % 3 === 0 ? 8 : i % 3 === 1 ? 4 : 2
    largeMarkers.push({
      resource: largeUri,
      severity,
      startLineNumber: i + 1,
      startColumn: (i % 40) + 1,
      message: `Large diagnostic #${i + 1}`,
      source: 'ts',
    })
  }
  markers = largeMarkers
  usePanelStore.setState({ pendingNavigation: null })

  await act(async () => {
    useEditorStore.setState({ currentFile: largeFile })
    await flushMicrotasks(2)
  })

  const viewport = container.querySelector('[data-testid="problems-list-viewport"]') as HTMLElement | null
  assert.ok(viewport, 'Windowed scroll viewport must be rendered')
  Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 240 })

  const mountedButtonsTop = Array.from(viewport.querySelectorAll('button'))
  assert.equal(latestCount, 1000, 'onCountChange must report full count of 1000')
  assert.ok(mountedButtonsTop.length > 0, 'Must mount visible diagnostic row buttons')
  assert.ok(
    mountedButtonsTop.length <= 30,
    `Mounted row buttons (${mountedButtonsTop.length}) must stay bounded to visible window + overscan (<= 30)`,
  )

  // First item must be highest severity (8) and lowest line number (1, since i=0 -> severity=8, line=1, col=1)
  assert.ok(
    mountedButtonsTop[0].textContent?.includes('Large diagnostic #1'),
    `Expected first sorted item to be line 1 error, got: ${mountedButtonsTop[0].textContent}`,
  )
  // Second item must be i=3 (severity=8, line=4, col=4)
  assert.ok(
    mountedButtonsTop[1].textContent?.includes('Large diagnostic #4'),
    `Expected second sorted item to be line 4 error, got: ${mountedButtonsTop[1].textContent}`,
  )

  // Click second button -> verify navigateToLine receives exact line=4, column=4, file=largeFile
  await act(async () => {
    mountedButtonsTop[1].click()
  })
  const navTop = usePanelStore.getState().pendingNavigation
  assert.ok(navTop, 'Clicking a diagnostic row must invoke navigateToLine')
  assert.equal(navTop.line, 4, 'navigateToLine must receive exact line')
  assert.equal(navTop.column, 4, 'navigateToLine must receive exact column')
  assert.equal(navTop.file, largeFile, 'navigateToLine must receive active file')

  // Scroll deep into the list (row ~500 -> scrollTop = 500 * 24 = 12000)
  await act(async () => {
    viewport.scrollTop = 12000
    viewport.dispatchEvent(new dom.window.Event('scroll', { bubbles: false }))
    flushRaf()
  })
  const mountedButtonsDeep = Array.from(viewport.querySelectorAll('button'))
  assert.ok(
    mountedButtonsDeep.length <= 30,
    `Scrolled mounted row buttons (${mountedButtonsDeep.length}) must remain bounded (<= 30)`,
  )
  assert.ok(
    !mountedButtonsDeep.some((b) => b.textContent?.includes('Large diagnostic #1 ')),
    'Top-most row should no longer be mounted after scrolling to row 500',
  )

  // Click a deep scrolled row and verify its line:column matches pendingNavigation
  const targetDeepBtn = mountedButtonsDeep[Math.floor(mountedButtonsDeep.length / 2)]
  const coordSpanText = targetDeepBtn.querySelectorAll('span')[1]?.textContent ?? ''
  const coordMatch = /^(\d+):(\d+)$/.exec(coordSpanText.trim())
  assert.ok(coordMatch, `Expected line:column text in coordinate span: ${coordSpanText}`)
  const expectedLine = Number(coordMatch[1])
  const expectedCol = Number(coordMatch[2])
  await act(async () => {
    targetDeepBtn.click()
  })
  const navDeep = usePanelStore.getState().pendingNavigation
  assert.ok(navDeep, 'Clicking a scrolled diagnostic row must invoke navigateToLine')
  assert.equal(navDeep.line, expectedLine, 'Scrolled row click must pass exact line')
  assert.equal(navDeep.column, expectedCol, 'Scrolled row click must pass exact column')
  assert.equal(navDeep.file, largeFile, 'Scrolled row click must pass active file')

  // Unmount cancels pending rAF and disposes subscription
  mock.resetMarkerCalls()
  resetRaf()
  await act(async () => {
    mock.emit([largeUri])
  })
  assert.equal(rafQueue.size, 1, 'Expected pending rAF before unmount')
  act(() => {
    root.unmount()
  })
  assert.equal(rafCancelCount, 1, 'Unmounting must cancel pending rAF')
  assert.equal(rafQueue.size, 0, 'No pending rAF should remain after unmount')
  assert.equal(mock.getStats().activeListeners, 0, 'Unmounting must dispose marker subscription')

  // =========================================================================
  // 3b. Scroll rAF batching, row-index deduplication (180 x 6px -> 45 commits),
  //     shrinking list clamping, ResizeObserver rAF batching, and unmount cleanup
  // =========================================================================
  type MockResizeCallback = (entries: Array<{ contentRect?: { height?: number } }>) => void
  const resizeInstances: Array<{
    callback: MockResizeCallback
    observed: Element[]
    disconnected: boolean
  }> = []
  const origResizeObserver = globalThis.ResizeObserver
  const origWinResizeObserver = dom.window.ResizeObserver

  class MockResizeObserver {
    private record: {
      callback: MockResizeCallback
      observed: Element[]
      disconnected: boolean
    }

    constructor(callback: MockResizeCallback) {
      this.record = { callback, observed: [], disconnected: false }
      resizeInstances.push(this.record)
    }

    observe(target: Element) {
      this.record.observed.push(target)
    }

    unobserve() {}

    disconnect() {
      this.record.disconnected = true
    }
  }

  Object.defineProperty(globalThis, 'ResizeObserver', {
    value: MockResizeObserver,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(dom.window, 'ResizeObserver', {
    value: MockResizeObserver,
    configurable: true,
    writable: true,
  })

  const scrollTestContainer = document.createElement('div')
  document.body.appendChild(scrollTestContainer)
  const scrollTestRoot = createRoot(scrollTestContainer)
  const scrollFile = '/workspace/src/scroll-perf.ts'
  const scrollUri = { path: scrollFile, toString: () => `file://${scrollFile}` }
  const fiveHundredMarkers: MarkerEntry[] = Array.from({ length: 500 }, (_, i) => ({
    resource: scrollUri,
    severity: 8,
    startLineNumber: i + 1,
    startColumn: 1,
    message: `Scroll diagnostic #${i + 1}`,
    source: 'ts',
  }))
  let scrollMarkers = fiveHundredMarkers
  const scrollMock = createMockMonaco(() => scrollMarkers)
  let scrollRenderCommits = 0
  useEditorStore.setState({ currentFile: scrollFile })

  try {
    resetRaf()
    await act(async () => {
      scrollTestRoot.render(
        React.createElement(
          Profiler,
          {
            id: 'ProblemsViewScrollPerf',
            onRender: () => {
              scrollRenderCommits += 1
            },
          },
          React.createElement(ProblemsView, {
            onCountChange: () => {},
            loadMonaco: async () => scrollMock.monacoModule,
          }),
        ),
      )
      await flushMicrotasks()
    })

    const scrollViewport = scrollTestContainer.querySelector(
      '[data-testid="problems-list-viewport"]',
    ) as HTMLElement | null
    assert.ok(scrollViewport, 'Scroll test viewport must mount')

    // Track clientHeight reads to verify ResizeObserver prefers contentRect.height
    let clientHeightReads = 0
    let mockClientHeight = 240
    Object.defineProperty(scrollViewport, 'clientHeight', {
      configurable: true,
      get: () => {
        clientHeightReads += 1
        return mockClientHeight
      },
    })

    // Trigger initial ResizeObserver measurement via contentRect.height = 240
    assert.equal(resizeInstances.length, 1, 'Expected 1 active ResizeObserver instance')
    const ro = resizeInstances[0]
    resetRaf()
    const commitsBeforeInitialResize = scrollRenderCommits
    await act(async () => {
      // Multiple ResizeObserver notifications in the same frame -> 1 rAF, uses contentRect.height
      ro.callback([{ contentRect: { height: 240.2 } }])
      ro.callback([{ contentRect: { height: 240.4 } }])
    })
    assert.equal(rafScheduleCount, 1, 'Burst ResizeObserver callbacks in one frame must schedule 1 rAF')
    assert.equal(clientHeightReads, 0, 'ResizeObserver with contentRect.height must not read el.clientHeight')
    await act(async () => {
      flushRaf()
    })
    assert.equal(clientHeightReads, 0, 'Flushing ResizeObserver with contentRect.height must not read el.clientHeight')
    assert.equal(
      scrollRenderCommits,
      commitsBeforeInitialResize + 1,
      'Initial viewport height update from 0 -> 240 must commit once',
    )

    // Sub-pixel ResizeObserver change that rounds to the same integer (240) must trigger 0 commits
    const commitsBeforeSameRoundHeight = scrollRenderCommits
    await act(async () => {
      ro.callback([{ contentRect: { height: 239.7 } }])
      flushRaf()
    })
    assert.equal(
      scrollRenderCommits,
      commitsBeforeSameRoundHeight,
      'ResizeObserver rounding to unchanged viewportHeight must trigger 0 commits',
    )

    // Resizing panel height from 240 -> 480 must update the visible row count
    const rowsBeforeGrow = scrollViewport.querySelectorAll('button').length
    await act(async () => {
      ro.callback([{ contentRect: { height: 480 } }])
      flushRaf()
    })
    const rowsAfterGrow = scrollViewport.querySelectorAll('button').length
    assert.ok(
      rowsAfterGrow > rowsBeforeGrow,
      `Growing viewport height 240 -> 480 must mount more visible rows (${rowsBeforeGrow} -> ${rowsAfterGrow})`,
    )
    // Restore to 240px for smooth scroll test
    await act(async () => {
      ro.callback([{ contentRect: { height: 240 } }])
      flushRaf()
    })

    // 180 x 6px smooth scroll steps -> sub-row steps (6, 12, 18) skip renders, total commits = 45
    const commitsBeforeSubRow = scrollRenderCommits
    for (const px of [6, 12, 18]) {
      await act(async () => {
        scrollViewport.scrollTop = px
        scrollViewport.dispatchEvent(new dom.window.Event('scroll', { bubbles: false }))
        flushRaf()
      })
    }
    assert.equal(
      scrollRenderCommits,
      commitsBeforeSubRow,
      'Sub-row 6px scroll steps within a single 24px row must trigger 0 React re-renders',
    )

    // Crossing the 24px boundary triggers 1 commit
    await act(async () => {
      scrollViewport.scrollTop = 24
      scrollViewport.dispatchEvent(new dom.window.Event('scroll', { bubbles: false }))
      flushRaf()
    })
    assert.equal(
      scrollRenderCommits,
      commitsBeforeSubRow + 1,
      'Crossing 24px row boundary must trigger 1 React commit',
    )

    // Reset to top and run full 180 x 6px smooth scroll simulation
    await act(async () => {
      scrollViewport.scrollTop = 0
      scrollViewport.dispatchEvent(new dom.window.Event('scroll', { bubbles: false }))
      flushRaf()
    })
    const commitsBefore180 = scrollRenderCommits
    for (let step = 1; step <= 180; step += 1) {
      await act(async () => {
        scrollViewport.scrollTop = step * 6
        scrollViewport.dispatchEvent(new dom.window.Event('scroll', { bubbles: false }))
        flushRaf()
      })
    }
    assert.equal(
      scrollRenderCommits - commitsBefore180,
      45,
      '180 steps x 6px smooth scroll must produce exactly 45 React commits (1 per 24px row)',
    )

    // Burst scroll events within a single frame coalesce into 1 rAF and land on the final scrollTop
    resetRaf()
    const commitsBeforeBurstScroll = scrollRenderCommits
    await act(async () => {
      for (const top of [1200, 2400, 4800, 11760]) {
        scrollViewport.scrollTop = top
        scrollViewport.dispatchEvent(new dom.window.Event('scroll', { bubbles: false }))
      }
    })
    assert.equal(rafScheduleCount, 1, 'Multiple scroll events in one frame must schedule 1 rAF')
    assert.equal(
      scrollRenderCommits,
      commitsBeforeBurstScroll,
      'Scroll events must not synchronously commit before animation frame',
    )
    await act(async () => {
      flushRaf()
    })
    assert.equal(
      scrollRenderCommits,
      commitsBeforeBurstScroll + 1,
      'Coalesced scroll burst must commit once on rAF',
    )
    assert.ok(
      scrollViewport.textContent?.includes('Scroll diagnostic #500'),
      'Final rAF must render the bottom-most diagnostic after fast scroll to bottom',
    )

    // Shrinking items.length while scrolled deep clamps visible slice without showing blank list
    scrollMarkers = fiveHundredMarkers.slice(0, 5)
    await act(async () => {
      scrollMock.emit([scrollUri])
      flushRaf()
      await flushMicrotasks(2)
    })
    const shrunkButtons = scrollViewport.querySelectorAll('button')
    assert.equal(
      shrunkButtons.length,
      5,
      'Shrinking items while scrolled deep must clamp visible window and render all 5 remaining items',
    )
    assert.ok(
      scrollViewport.textContent?.includes('Scroll diagnostic #1'),
      'Shrunk list must render from row 0 without blank gap',
    )

    // Unmounting cancels pending scroll rAF + pending resize rAF and disconnects ResizeObserver
    resetRaf()
    await act(async () => {
      scrollViewport.scrollTop = 48
      scrollViewport.dispatchEvent(new dom.window.Event('scroll', { bubbles: false }))
      ro.callback([{ contentRect: { height: 320 } }])
    })
    assert.equal(rafQueue.size, 2, 'Expected 1 pending scroll rAF and 1 pending resize rAF before unmount')
    act(() => {
      scrollTestRoot.unmount()
    })
    assert.equal(rafCancelCount, 2, 'Unmounting must cancel both pending scroll and resize rAFs')
    assert.equal(rafQueue.size, 0, 'No pending rAF should remain after unmount')
    assert.equal(ro.disconnected, true, 'Unmounting must disconnect ResizeObserver')
  } finally {
    Object.defineProperty(globalThis, 'ResizeObserver', {
      value: origResizeObserver,
      configurable: true,
      writable: true,
    })
    Object.defineProperty(dom.window, 'ResizeObserver', {
      value: origWinResizeObserver,
      configurable: true,
      writable: true,
    })
    scrollTestContainer.remove()
  }

  // =========================================================================
  // 4. Micro-benchmark (7 trials): 1000-marker burst (50 events/frame)
  //    Windowed + coalesced ProblemsView vs unwindowed synchronous baseline
  // =========================================================================
  function UnwindowedBaseline({ items }: { items: MarkerEntry[] }) {
    return React.createElement(
      'div',
      null,
      items.map((m) =>
        React.createElement(
          'button',
          {
            type: 'button',
            key: `${m.resource.toString()}:${m.startLineNumber}:${m.startColumn}:${m.message}`,
          },
          React.createElement('span', null, m.message),
          React.createElement('span', null, `${m.startLineNumber}:${m.startColumn}`),
          React.createElement('span', null, m.source || 'monaco'),
        ),
      ),
    )
  }

  const TRIALS = 7
  const optimizedTimes: number[] = []
  const baselineTimes: number[] = []

  // Benchmark optimized ProblemsView
  const optContainer = document.createElement('div')
  document.body.appendChild(optContainer)
  const optRoot = createRoot(optContainer)
  let benchMarkers: MarkerEntry[] = []
  const benchMock = createMockMonaco(() => benchMarkers)
  useEditorStore.setState({ currentFile: largeFile })

  await act(async () => {
    optRoot.render(
      React.createElement(ProblemsView, {
        onCountChange: () => {},
        loadMonaco: async () => benchMock.monacoModule,
      }),
    )
    await flushMicrotasks()
  })

  for (let trial = 0; trial < TRIALS; trial += 1) {
    resetRaf()
    const t0 = performance.now()
    await act(async () => {
      for (let burst = 0; burst < 50; burst += 1) {
        benchMarkers = largeMarkers.map((m, idx) =>
          idx === 0 ? { ...m, message: `Trial ${trial} burst ${burst}` } : m,
        )
        benchMock.emit([largeUri])
      }
      flushRaf()
    })
    optimizedTimes.push(performance.now() - t0)
  }
  act(() => {
    optRoot.unmount()
  })
  optContainer.remove()

  // Benchmark unwindowed synchronous baseline (50 synchronous refreshes of 1000 rows)
  const baseContainer = document.createElement('div')
  document.body.appendChild(baseContainer)
  const baseRoot = createRoot(baseContainer)
  act(() => {
    baseRoot.render(React.createElement(UnwindowedBaseline, { items: [] }))
  })

  for (let trial = 0; trial < TRIALS; trial += 1) {
    const t0 = performance.now()
    act(() => {
      for (let burst = 0; burst < 50; burst += 1) {
        const next = largeMarkers
          .map((m, idx) => (idx === 0 ? { ...m, message: `Trial ${trial} burst ${burst}` } : m))
          .sort((a, b) => b.severity - a.severity || a.startLineNumber - b.startLineNumber)
        baseRoot.render(React.createElement(UnwindowedBaseline, { items: next }))
      }
    })
    baselineTimes.push(performance.now() - t0)
  }
  act(() => {
    baseRoot.unmount()
  })
  baseContainer.remove()

  const optSorted = [...optimizedTimes].sort((a, b) => a - b)
  const baseSorted = [...baselineTimes].sort((a, b) => a - b)
  const optMedian = percentile(optSorted, 50)
  const optP95 = percentile(optSorted, 95)
  const baseMedian = percentile(baseSorted, 50)
  const baseP95 = percentile(baseSorted, 95)

  assert.ok(
    optMedian < baseMedian,
    `Expected optimized median (${optMedian.toFixed(2)}ms) < baseline median (${baseMedian.toFixed(2)}ms)`,
  )
  assert.ok(
    optP95 < baseP95,
    `Expected optimized p95 (${optP95.toFixed(2)}ms) < baseline p95 (${baseP95.toFixed(2)}ms)`,
  )

  console.log(
    `PASS ProblemsView coalesce & windowing tests (benchmark ${TRIALS} trials: optimized median=${optMedian.toFixed(2)}ms p95=${optP95.toFixed(2)}ms vs baseline median=${baseMedian.toFixed(2)}ms p95=${baseP95.toFixed(2)}ms)`,
  )
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
