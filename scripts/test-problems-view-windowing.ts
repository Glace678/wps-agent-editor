/**
 * Regression tests for ProblemsView windowing, Monaco marker resource filtering,
 * requestAnimationFrame coalescing, and persistent marker subscription across tab switches.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import React, { act } from 'react'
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
  const id = nextRafId++
  rafScheduleCount += 1
  rafQueue.set(id, cb)
  return id
}

const mockCancelAnimationFrame = (id: number): void => {
  if (rafQueue.delete(id)) {
    rafCancelCount += 1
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

async function flushMicrotasks(ticks = 6) {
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

function makeMarkers(filePath: string, count: number, prefix = 'Diagnostic'): MarkerEntry[] {
  const result: MarkerEntry[] = []
  for (let i = 1; i <= count; i += 1) {
    result.push({
      resource: { path: filePath, toString: () => `file://${filePath}` },
      severity: i % 3 === 0 ? 4 : 8,
      startLineNumber: i,
      startColumn: (i % 12) + 1,
      message: `${prefix} #${i}`,
      source: 'ts',
    })
  }
  return result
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

  let currentMarkers: MarkerEntry[] = [
    ...makeMarkers('/src/alpha.ts', 1000, 'AlphaError'),
    ...makeMarkers('/src/beta.ts', 3, 'BetaError'),
  ]

  const markerListeners = new Set<(resources: readonly unknown[]) => void>()
  let disposedCount = 0
  let getModelMarkersCalls = 0
  let loadCalls = 0

  const mockMonaco = {
    editor: {
      getModelMarkers: () => {
        getModelMarkersCalls += 1
        return currentMarkers
      },
      onDidChangeMarkers: (listener: (resources: readonly unknown[]) => void) => {
        markerListeners.add(listener)
        return {
          dispose: () => {
            disposedCount += 1
            markerListeners.delete(listener)
          },
        }
      },
    },
    Uri: {
      file: (p: string) => ({ path: p.replace(/\\/g, '/') }),
    },
  }

  const loadMonaco = async () => {
    loadCalls += 1
    return mockMonaco
  }

  useEditorStore.setState({ currentFile: '/src/alpha.ts' })
  usePanelStore.setState({ pendingNavigation: null })
  visibilityStateValue = 'visible'

  const container = document.getElementById('root')!
  const root = createRoot(container)
  let latestCount = -1
  const onCountChange = (c: number) => {
    latestCount = c
  }

  try {
    // 1. Mount with 1,000 markers -> DOM button count must be bounded (windowed),
    //    while onCountChange reports the full 1,000 count.
    await act(async () => {
      root.render(React.createElement(ProblemsView, { onCountChange, loadMonaco }))
      await flushMicrotasks()
    })

    assert.equal(loadCalls, 1, 'Initial mount should load monaco-editor once')
    assert.equal(markerListeners.size, 1, 'Initial mount should attach one marker listener')
    assert.equal(disposedCount, 0, 'Initial mount should not dispose marker listener')
    assert.equal(latestCount, 1000, 'onCountChange must report total marker count (1000)')

    const initialButtons = container.querySelectorAll('button')
    assert.ok(initialButtons.length > 0, 'Windowed list must render visible diagnostic rows')
    assert.ok(
      initialButtons.length < 100,
      `Expected bounded DOM button count (< 100) for 1000 markers, got ${initialButtons.length}`,
    )

    // Scroll down to row ~500 and verify the visible window shifts and click navigation works.
    const scrollContainer = container.firstElementChild as HTMLElement
    assert.ok(scrollContainer, 'Scroll container must be mounted')
    Object.defineProperty(scrollContainer, 'clientHeight', { value: 240, configurable: true })

    await act(async () => {
      scrollContainer.scrollTop = 500 * 24
      scrollContainer.dispatchEvent(new dom.window.Event('scroll'))
      await flushMicrotasks()
    })

    const scrolledButtons = container.querySelectorAll('button')
    assert.ok(
      scrolledButtons.length > 0 && scrolledButtons.length < 100,
      `Expected bounded DOM button count after scroll, got ${scrolledButtons.length}`,
    )
    const firstScrolledText = scrolledButtons[0].textContent ?? ''
    assert.ok(
      !firstScrolledText.includes('AlphaError #1 '),
      `Expected window to move past top rows after scrolling, first row was: ${firstScrolledText}`,
    )

    // Clicking a rendered row must still invoke navigateToLine with the expected line/column/file.
    await act(async () => {
      scrolledButtons[0].click()
      await flushMicrotasks()
    })
    const nav = usePanelStore.getState().pendingNavigation
    assert.ok(nav, 'Clicking a windowed diagnostic row must trigger navigateToLine')
    assert.equal(nav.file, '/src/alpha.ts', 'navigateToLine must pass active currentFile')
    assert.ok(nav.line > 1, `Expected navigated line > 1 after scroll, got ${nav.line}`)

    // 2. Unrelated resource URI updates must skip getModelMarkers and skip scheduling rAF.
    const callsBeforeUnrelated = getModelMarkersCalls
    const rafBeforeUnrelated = rafScheduleCount
    await act(async () => {
      for (const listener of markerListeners) {
        listener([{ path: '/src/unrelated.ts' }])
      }
      flushRaf()
      await flushMicrotasks()
    })
    assert.equal(
      getModelMarkersCalls,
      callsBeforeUnrelated,
      'Unrelated resource URI must not trigger getModelMarkers refresh',
    )
    assert.equal(
      rafScheduleCount,
      rafBeforeUnrelated,
      'Unrelated resource URI must not schedule a requestAnimationFrame',
    )

    // 3. Burst of marker notifications for the active file must coalesce into a single rAF refresh.
    const callsBeforeBurst = getModelMarkersCalls
    const rafBeforeBurst = rafScheduleCount
    await act(async () => {
      currentMarkers = [
        ...makeMarkers('/src/alpha.ts', 1001, 'AlphaError'),
        ...makeMarkers('/src/beta.ts', 3, 'BetaError'),
      ]
      for (let i = 0; i < 10; i += 1) {
        for (const listener of markerListeners) {
          listener([{ path: '/src/alpha.ts' }])
        }
      }
      await flushMicrotasks()
    })
    assert.equal(
      getModelMarkersCalls,
      callsBeforeBurst,
      'Marker burst must defer refresh until requestAnimationFrame fires',
    )
    assert.equal(
      rafScheduleCount - rafBeforeBurst,
      1,
      'Burst of 10 marker events must schedule exactly 1 requestAnimationFrame',
    )

    await act(async () => {
      const flushed = flushRaf()
      assert.equal(flushed, 1, 'Exactly 1 coalesced rAF callback should be pending')
      await flushMicrotasks()
    })
    assert.equal(
      getModelMarkersCalls,
      callsBeforeBurst + 1,
      'Coalesced burst must call getModelMarkers exactly once',
    )
    assert.equal(latestCount, 1001, 'Coalesced refresh must update total marker count')

    // 4. Pending coalesced rAF must be canceled when document becomes hidden.
    const callsBeforeHide = getModelMarkersCalls
    const cancelsBeforeHide = rafCancelCount
    await act(async () => {
      for (const listener of markerListeners) {
        listener([{ path: '/src/alpha.ts' }])
      }
      assert.equal(rafQueue.size, 1, 'Expected 1 pending rAF before hiding document')
      setVisibility('hidden')
      await flushMicrotasks()
    })
    assert.equal(rafQueue.size, 0, 'Pending rAF must be canceled when document becomes hidden')
    assert.equal(rafCancelCount, cancelsBeforeHide + 1, 'cancelAnimationFrame must be called on hide')
    assert.equal(getModelMarkersCalls, callsBeforeHide, 'Hiding document must not trigger refresh')

    // Restore visibility so subsequent assertions run while visible.
    await act(async () => {
      setVisibility('visible')
      await flushMicrotasks()
    })

    // 5. Resource entry omitting .path must still trigger a refresh defensively.
    const callsBeforeNoPath = getModelMarkersCalls
    await act(async () => {
      for (const listener of markerListeners) {
        listener([{}])
      }
      flushRaf()
      await flushMicrotasks()
    })
    assert.equal(
      getModelMarkersCalls,
      callsBeforeNoPath + 1,
      'Resource entry omitting .path must trigger refresh',
    )

    // 6. Switching currentFile across tabs must NOT dispose markerSubscription or reload monaco.
    const loadCallsBeforeSwitch = loadCalls
    const disposedBeforeSwitch = disposedCount
    const callsBeforeSwitch = getModelMarkersCalls

    await act(async () => {
      useEditorStore.setState({ currentFile: '/src/beta.ts' })
      await flushMicrotasks()
    })
    assert.equal(
      disposedCount,
      disposedBeforeSwitch,
      'Switching currentFile must not dispose markerSubscription',
    )
    assert.equal(
      loadCalls,
      loadCallsBeforeSwitch,
      'Switching currentFile must not call loadMonaco() again',
    )
    assert.equal(markerListeners.size, 1, 'Exactly one marker listener must stay attached')
    assert.equal(
      getModelMarkersCalls,
      callsBeforeSwitch + 1,
      'Switching currentFile must refresh diagnostics for the new file',
    )
    assert.equal(latestCount, 3, 'Switching to /src/beta.ts must report 3 diagnostics')
    assert.ok(
      container.textContent?.includes('BetaError #1'),
      'Switching to /src/beta.ts must display beta diagnostics',
    )

    // 7. When currentFile is null, any resource notification refreshes all markers.
    await act(async () => {
      useEditorStore.setState({ currentFile: null })
      await flushMicrotasks()
    })
    assert.equal(disposedCount, 0, 'Switching currentFile to null must not dispose markerSubscription')
    assert.equal(latestCount, 1004, 'With currentFile=null, all markers across files are shown')

    const callsBeforeNullFileEvent = getModelMarkersCalls
    await act(async () => {
      for (const listener of markerListeners) {
        listener([{ path: '/src/any-other-file.ts' }])
      }
      flushRaf()
      await flushMicrotasks()
    })
    assert.equal(
      getModelMarkersCalls,
      callsBeforeNullFileEvent + 1,
      'With currentFile=null, marker events for any resource must refresh',
    )

    // 8. Unmounting with a pending rAF cancels the rAF and disposes markerSubscription once.
    await act(async () => {
      for (const listener of markerListeners) {
        listener([{ path: '/src/beta.ts' }])
      }
      assert.equal(rafQueue.size, 1, 'Expected pending rAF before unmount')
      root.unmount()
    })
    assert.equal(rafQueue.size, 0, 'Unmounting must cancel pending rAF')
    assert.equal(disposedCount, 1, 'Unmounting must dispose markerSubscription exactly once')
    assert.equal(markerListeners.size, 0, 'No marker listeners should remain after unmount')

    console.log('PASS ProblemsView windowing, resource filtering, rAF coalescing, and persistent subscription')
  } finally {
    useEditorStore.setState({ currentFile: null })
    usePanelStore.setState({ pendingNavigation: null })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
