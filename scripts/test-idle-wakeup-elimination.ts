/**
 * Unit tests for idle/hidden renderer wakeup elimination:
 * 1. ProblemsView: event-driven monaco.editor.onDidChangeMarkers subscription,
 *    zero setInterval polling, visibilitychange gating, shallow-equal dedupe,
 *    and MAX_FAILURES retry recovery.
 * 2. installCacheVisibilityLifecycle: pauses sweepTimer when hidden, restarts
 *    when visible, skips initial timer if already hidden, and preserves the
 *    120s hiddenTimer clear delay.
 * 3. WordCaret: hides immediately and clears data-officeagentic-caret-active
 *    on window blur, document.hasFocus() === false, and document visibilitychange
 *    to 'hidden', then restores on window focus / 'visible'.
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

const mockRequestAnimationFrame = (cb: FrameRequestCallback): number => {
  const id = nextRafId++
  rafQueue.set(id, cb)
  return id
}

const mockCancelAnimationFrame = (id: number): void => {
  rafQueue.delete(id)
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
let hasFocusValue = true

Object.defineProperty(dom.window.document, 'visibilityState', {
  configurable: true,
  get: () => visibilityStateValue,
})
Object.defineProperty(dom.window.document, 'hasFocus', {
  configurable: true,
  value: () => hasFocusValue,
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

async function testProblemsView() {
  const problemsViewPath = '../src/components/layout/panel/ProblemsView'
  const { ProblemsView } = (await import(problemsViewPath)) as {
    ProblemsView: React.ComponentType<{
      onCountChange: (count: number) => void
      loadMonaco?: () => Promise<unknown>
      retryDelayMs?: number
    }>
  }
  const { useEditorStore } = await import('../src/stores/editor.store')

  type MarkerEntry = {
    resource: { path: string; toString: () => string }
    severity: number
    startLineNumber: number
    startColumn: number
    message: string
    source?: string
  }

  let currentMarkers: MarkerEntry[] = [
    {
      resource: { path: '/src/app.ts', toString: () => 'file:///src/app.ts' },
      severity: 8,
      startLineNumber: 12,
      startColumn: 4,
      message: 'Unexpected token',
      source: 'ts',
    },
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
      file: (p: string) => ({ path: p }),
    },
  }

  const loadMonaco = async () => {
    loadCalls += 1
    return mockMonaco
  }

  const origSetInterval = dom.window.setInterval
  let setIntervalCalls = 0
  dom.window.setInterval = ((...args: Parameters<typeof setInterval>) => {
    setIntervalCalls += 1
    return origSetInterval(...args)
  }) as typeof setInterval

  useEditorStore.setState({ currentFile: '/src/app.ts' })
  visibilityStateValue = 'visible'

  const container = document.getElementById('root')!
  const root = createRoot(container)
  let renderCount = 0
  let latestCount = -1
  const onCountChange = (c: number) => {
    latestCount = c
  }

  try {
    await act(async () => {
      root.render(
        React.createElement(
          Profiler,
          {
            id: 'ProblemsView',
            onRender: () => {
              renderCount += 1
            },
          },
          React.createElement(ProblemsView, { onCountChange, loadMonaco }),
        ),
      )
      await flushMicrotasks()
    })

    assert.equal(setIntervalCalls, 0, 'ProblemsView must not call window.setInterval')
    assert.equal(loadCalls, 1, 'ProblemsView must load monaco-editor once inside effect')
    assert.equal(markerListeners.size, 1, 'ProblemsView must subscribe to monaco.editor.onDidChangeMarkers')
    assert.equal(latestCount, 1, 'ProblemsView must report initial marker count')
    assert.ok(container.textContent?.includes('Unexpected token'), 'ProblemsView must render initial marker')

    // Firing onDidChangeMarkers with identical markers must trigger 0 React renders.
    const rendersBeforeUnchanged = renderCount
    await act(async () => {
      currentMarkers = [
        {
          resource: { path: '/src/app.ts', toString: () => 'file:///src/app.ts' },
          severity: 8,
          startLineNumber: 12,
          startColumn: 4,
          message: 'Unexpected token',
          source: 'ts',
        },
      ]
      for (const listener of markerListeners) listener([])
      await flushMicrotasks()
    })
    assert.equal(
      renderCount,
      rendersBeforeUnchanged,
      'Unchanged marker list must trigger 0 React re-renders',
    )

    // While hidden, marker events must be skipped.
    const markerReadsBeforeHidden = getModelMarkersCalls
    await act(async () => {
      setVisibility('hidden')
      currentMarkers = [
        ...currentMarkers,
        {
          resource: { path: '/src/app.ts', toString: () => 'file:///src/app.ts' },
          severity: 4,
          startLineNumber: 20,
          startColumn: 1,
          message: 'Unused variable',
          source: 'ts',
        },
      ]
      for (const listener of markerListeners) listener([])
      await flushMicrotasks()
    })
    assert.equal(
      getModelMarkersCalls,
      markerReadsBeforeHidden,
      'ProblemsView must skip refreshes while document.visibilityState is hidden',
    )
    assert.equal(latestCount, 1, 'Marker count must not update while hidden')

    // Returning to visible runs one refresh and picks up the new marker.
    await act(async () => {
      setVisibility('visible')
      await flushMicrotasks()
    })
    assert.equal(
      getModelMarkersCalls,
      markerReadsBeforeHidden + 1,
      'ProblemsView must run one refresh on return to visible',
    )
    assert.equal(latestCount, 2, 'Marker count must update on return to visible')
    assert.ok(container.textContent?.includes('Unused variable'), 'New marker must render on return to visible')

    // Unmount disposes marker subscription.
    act(() => {
      root.unmount()
    })
    assert.equal(disposedCount, 1, 'Unmounting ProblemsView must dispose onDidChangeMarkers subscription')
    assert.equal(markerListeners.size, 0, 'No marker listeners should remain after unmount')

    // Chunk-load failure + MAX_FAILURES + user-triggered retry recovery.
    const root2 = createRoot(container)
    let failRemaining = 3
    let retryLoadCalls = 0
    const flakyLoadMonaco = async () => {
      retryLoadCalls += 1
      if (failRemaining > 0) {
        failRemaining -= 1
        throw new Error('ChunkLoadError')
      }
      return mockMonaco
    }

    act(() => {
      root2.render(
        React.createElement(ProblemsView, {
          onCountChange,
          loadMonaco: flakyLoadMonaco,
          retryDelayMs: 5,
        }),
      )
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80))
    })

    assert.equal(retryLoadCalls, 3, 'Should stop automatic retries after MAX_FAILURES (3)')
    const retryBtn = container.querySelector('button')
    assert.ok(retryBtn, 'Should render retry button after MAX_FAILURES')

    await act(async () => {
      retryBtn!.click()
      await flushMicrotasks()
    })

    assert.equal(retryLoadCalls, 4, 'Clicking retry button must re-attempt loading monaco-editor')
    assert.equal(markerListeners.size, 1, 'Successful retry must attach onDidChangeMarkers')
    assert.ok(container.textContent?.includes('Unexpected token'), 'Markers must render after retry recovery')

    act(() => {
      root2.unmount()
    })
    assert.equal(markerListeners.size, 0, 'Unmounting after retry must dispose marker subscription')
  } finally {
    dom.window.setInterval = origSetInterval
  }
}

async function testCacheLifecycleHiddenPauseAndResume() {
  const {
    installCacheVisibilityLifecycle,
    registerCacheEvictionParticipant,
  } = await import('../src/lib/cache-lifecycle')

  type IntervalRecord = { id: number; fn: () => void; ms: number; cleared: boolean }
  type TimeoutRecord = { id: number; fn: () => void; ms: number; cleared: boolean }

  const intervals: IntervalRecord[] = []
  const timeouts: TimeoutRecord[] = []
  let nextTimerId = 100

  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout

  globalThis.setInterval = ((fn: () => void, ms?: number) => {
    const rec: IntervalRecord = { id: nextTimerId++, fn, ms: ms ?? 0, cleared: false }
    intervals.push(rec)
    return rec.id as unknown as ReturnType<typeof setInterval>
  }) as typeof setInterval

  globalThis.clearInterval = ((id?: ReturnType<typeof setInterval>) => {
    const rec = intervals.find((r) => r.id === (id as unknown as number))
    if (rec) rec.cleared = true
  }) as typeof clearInterval

  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    const rec: TimeoutRecord = { id: nextTimerId++, fn, ms: ms ?? 0, cleared: false }
    timeouts.push(rec)
    return rec.id as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout

  globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    const rec = timeouts.find((r) => r.id === (id as unknown as number))
    if (rec) rec.cleared = true
  }) as typeof clearTimeout

  let idleEvictions = 0
  let clearCalls = 0
  const unregister = registerCacheEvictionParticipant({
    id: 'test-idle-wakeup-cache',
    evictIdle: () => {
      idleEvictions += 1
      return 0
    },
    clear: () => {
      clearCalls += 1
    },
  })

  try {
    visibilityStateValue = 'visible'
    const stop = installCacheVisibilityLifecycle({ sweepIntervalMs: 60_000 })

    // Visible on install -> exactly 1 active sweep interval.
    assert.equal(intervals.filter((i) => !i.cleared).length, 1, 'sweepTimer must start when visible')

    // Transition to hidden -> sweepTimer cleared, 120s hiddenTimer scheduled.
    setVisibility('hidden')
    assert.equal(intervals.filter((i) => !i.cleared).length, 0, 'sweepTimer must be cleared when hidden')
    assert.equal(timeouts.filter((t) => !t.cleared).length, 1, 'hiddenTimer must be scheduled when hidden')
    assert.equal(timeouts[0].ms, 120_000, 'hiddenTimer must preserve 120s default delay')
    assert.equal(clearCalls, 0, 'Caches must not clear synchronously before 120s delay')

    // Firing hiddenTimer while still hidden clears registered caches.
    timeouts[0].cleared = true
    timeouts[0].fn()
    assert.equal(clearCalls, 1, 'hiddenTimer firing while hidden must clear caches')

    // Return to visible -> sweepTimer restarts.
    setVisibility('visible')
    assert.equal(intervals.filter((i) => !i.cleared).length, 1, 'sweepTimer must restart when returning to visible')

    // Running the restarted sweepTimer invokes evictIdleCaches.
    const activeSweep = intervals.find((i) => !i.cleared)!
    activeSweep.fn()
    assert.equal(idleEvictions, 1, 'Restarted sweepTimer must invoke idle cache sweeps')

    // Brief hide + show cancels pending hiddenTimer before it fires.
    setVisibility('hidden')
    assert.equal(intervals.filter((i) => !i.cleared).length, 0, 'sweepTimer must pause again on second hide')
    const secondHiddenTimer = timeouts.find((t) => !t.cleared)!
    assert.ok(secondHiddenTimer, 'Second hide must schedule hiddenTimer')
    setVisibility('visible')
    assert.equal(secondHiddenTimer.cleared, true, 'Returning to visible must cancel pending hiddenTimer')
    assert.equal(intervals.filter((i) => !i.cleared).length, 1, 'sweepTimer must restart again on visible')

    stop()
    assert.equal(intervals.filter((i) => !i.cleared).length, 0, 'Cleanup must stop sweepTimer')

    // Installing while already hidden must not start sweepTimer until visible.
    intervals.length = 0
    timeouts.length = 0
    visibilityStateValue = 'hidden'
    const stopHidden = installCacheVisibilityLifecycle({ sweepIntervalMs: 60_000 })
    assert.equal(intervals.filter((i) => !i.cleared).length, 0, 'Must not start sweepTimer if installed while hidden')
    setVisibility('visible')
    assert.equal(intervals.filter((i) => !i.cleared).length, 1, 'Must start sweepTimer once visible')
    stopHidden()
  } finally {
    unregister()
    globalThis.setInterval = origSetInterval
    globalThis.clearInterval = origClearInterval
    globalThis.setTimeout = origSetTimeout
    globalThis.clearTimeout = origClearTimeout
  }
}

async function testWordCaretBlurAndVisibility() {
  const wordCaretPath = '../src/lightweight-office/components/WordCaret'
  const { WordCaret } = (await import(wordCaretPath)) as {
    WordCaret: React.ComponentType<{
      editorRootRef: React.RefObject<HTMLElement | null>
      editor: unknown
      superdoc: unknown
      viewMode: string
      zoom?: number
    }>
  }

  const container = document.getElementById('root')!
  container.innerHTML = ''
  const editorPanel = document.createElement('div')
  editorPanel.className = 'word-editor-panel'
  editorPanel.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    right: 800,
    bottom: 600,
    width: 800,
    height: 600,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  })
  const proseMirror = document.createElement('div')
  proseMirror.className = 'ProseMirror ProseMirror-focused'
  proseMirror.tabIndex = 0
  editorPanel.appendChild(proseMirror)
  container.appendChild(editorPanel)

  const mountNode = document.createElement('div')
  editorPanel.appendChild(mountNode)

  const editorRootRef = { current: editorPanel as HTMLElement | null }
  const fakeEditor = {
    view: {
      state: { selection: { from: 1 } },
      coordsAtPos: () => ({ left: 40, right: 41, top: 20, bottom: 38 }),
    },
  }

  const origGetSelection = dom.window.getSelection
  dom.window.getSelection = (() => ({
    rangeCount: 1,
    isCollapsed: true,
    getRangeAt: () => ({
      startContainer: proseMirror,
      getClientRects: () => [],
      getBoundingClientRect: () => ({ left: 40, top: 20, height: 18 }),
    }),
  })) as unknown as typeof dom.window.getSelection

  const root = createRoot(mountNode)

  try {
    visibilityStateValue = 'visible'
    hasFocusValue = true
    proseMirror.focus()

    act(() => {
      root.render(
        React.createElement(WordCaret, {
          editorRootRef,
          editor: fakeEditor,
          superdoc: null,
          viewMode: 'page',
        }),
      )
    })
    act(() => {
      flushRaf()
    })

    assert.ok(
      mountNode.querySelector('[data-testid="officeagentic-word-caret"]'),
      'WordCaret must render when editor is focused and window is visible',
    )
    assert.equal(
      editorPanel.getAttribute('data-officeagentic-caret-active'),
      'true',
      'data-officeagentic-caret-active must be true when custom caret is visible',
    )

    // Window blur must immediately hide caret and clear data-officeagentic-caret-active without waiting for rAF.
    hasFocusValue = false
    act(() => {
      dom.window.dispatchEvent(new dom.window.Event('blur'))
    })
    assert.equal(
      mountNode.querySelector('[data-testid="officeagentic-word-caret"]'),
      null,
      'WordCaret must hide immediately on window blur',
    )
    assert.equal(
      editorPanel.getAttribute('data-officeagentic-caret-active'),
      null,
      'data-officeagentic-caret-active must be removed on window blur',
    )

    // Selection change while window lacks focus must not re-show caret.
    act(() => {
      dom.window.document.dispatchEvent(new dom.window.Event('selectionchange'))
      flushRaf()
    })
    assert.equal(
      mountNode.querySelector('[data-testid="officeagentic-word-caret"]'),
      null,
      'WordCaret must stay hidden while document.hasFocus() is false',
    )

    // Window focus restores caret and data-officeagentic-caret-active.
    hasFocusValue = true
    act(() => {
      dom.window.dispatchEvent(new dom.window.Event('focus'))
      flushRaf()
    })
    assert.ok(
      mountNode.querySelector('[data-testid="officeagentic-word-caret"]'),
      'WordCaret must restore on window focus',
    )
    assert.equal(
      editorPanel.getAttribute('data-officeagentic-caret-active'),
      'true',
      'data-officeagentic-caret-active must be restored on window focus',
    )

    // document visibilitychange -> hidden immediately hides caret and clears attribute.
    act(() => {
      setVisibility('hidden')
    })
    assert.equal(
      mountNode.querySelector('[data-testid="officeagentic-word-caret"]'),
      null,
      'WordCaret must hide immediately when document becomes hidden',
    )
    assert.equal(
      editorPanel.getAttribute('data-officeagentic-caret-active'),
      null,
      'data-officeagentic-caret-active must be removed when document becomes hidden',
    )

    // Returning to visible restores caret.
    act(() => {
      setVisibility('visible')
      flushRaf()
    })
    assert.ok(
      mountNode.querySelector('[data-testid="officeagentic-word-caret"]'),
      'WordCaret must restore when document returns to visible',
    )
    assert.equal(
      editorPanel.getAttribute('data-officeagentic-caret-active'),
      'true',
      'data-officeagentic-caret-active must be restored when document returns to visible',
    )

    act(() => {
      root.unmount()
    })
    assert.equal(
      editorPanel.getAttribute('data-officeagentic-caret-active'),
      null,
      'Unmounting WordCaret must clear data-officeagentic-caret-active',
    )
  } finally {
    dom.window.getSelection = origGetSelection
  }
}

async function main() {
  await testProblemsView()
  await testCacheLifecycleHiddenPauseAndResume()
  await testWordCaretBlurAndVisibility()
  console.log('PASS idle wakeup elimination unit tests (ProblemsView, cache-lifecycle, WordCaret)')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
