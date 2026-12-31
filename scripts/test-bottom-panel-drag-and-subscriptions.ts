import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import React, { Profiler, act } from 'react'
import { createRoot } from 'react-dom/client'

const require = createRequire(import.meta.url)

// Set up JSDOM + tracked localStorage + manual rAF queue BEFORE importing stores/components.
const { JSDOM } = require('jsdom') as {
  JSDOM: new (html: string, options?: { url?: string }) => {
    window: Window & typeof globalThis
  }
}

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/',
})

const storageMap = new Map<string, string>()
let localStorageSetCount = 0
const trackedStorage: Storage = {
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
    localStorageSetCount += 1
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
  rafCancelCount += 1
  rafQueue.delete(id)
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

// Install globals for React + Zustand + components
Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true })
Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true })
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true })
Object.defineProperty(globalThis, 'HTMLElement', { value: dom.window.HTMLElement, configurable: true })
Object.defineProperty(globalThis, 'MouseEvent', { value: dom.window.MouseEvent, configurable: true })
Object.defineProperty(globalThis, 'KeyboardEvent', { value: dom.window.KeyboardEvent, configurable: true })
Object.defineProperty(globalThis, 'Event', { value: dom.window.Event, configurable: true })
Object.defineProperty(globalThis, 'Node', { value: dom.window.Node, configurable: true })
Object.defineProperty(globalThis, 'localStorage', { value: trackedStorage, configurable: true })
Object.defineProperty(dom.window, 'localStorage', { value: trackedStorage, configurable: true })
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
Object.defineProperty(dom.window, 'innerHeight', { value: 1000, configurable: true, writable: true })
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

async function main() {
  const panelStoreMod = await import('../src/stores/panel.store')
  const debugStoreMod = await import('../src/stores/debug.store')
  const pointerDragMod = await import('../src/hooks/use-pointer-drag')
  const bottomPanelBodyPath = '../src/components/layout/BottomPanelBody'
  const bottomPanelShellPath = '../src/components/layout/BottomPanel'
  const tooltipPath = '../src/components/ui/tooltip'
  const bottomPanelBodyMod = (await import(bottomPanelBodyPath)) as {
    BottomPanelBody: React.ComponentType
  }
  const bottomPanelShellMod = (await import(bottomPanelShellPath)) as {
    BottomPanel: React.ComponentType
  }
  const tooltipMod = (await import(tooltipPath)) as {
    TooltipProvider: React.ComponentType<{ children?: React.ReactNode }>
  }

  const { usePanelStore, PANEL_MIN_HEIGHT } = panelStoreMod
  const { useDebugStore } = debugStoreMod
  const { useDocumentDrag } = pointerDragMod
  const { BottomPanelBody } = bottomPanelBodyMod
  const { BottomPanel } = bottomPanelShellMod
  const { TooltipProvider } = tooltipMod

  // =========================================================================
  // (a) 200 setHeight calls with 100 clamped duplicates emit only non-duplicate
  //     Zustand notifications and localStorage.setItem writes
  // =========================================================================
  usePanelStore.setState({ height: 200 })
  localStorageSetCount = 0
  let storeNotifications = 0
  const unsubPanel = usePanelStore.subscribe(() => {
    storeNotifications += 1
  })

  // 100 distinct heights: 201..300
  for (let i = 1; i <= 100; i += 1) {
    usePanelStore.getState().setHeight(200 + i)
  }
  // 100 clamped duplicates: 50 below min (clamps to 96; 1st changes 300->96, next 49 are duplicates)
  // + 50 above max 800 (clamps to 800; 1st changes 96->800, next 49 are duplicates)
  for (let i = 0; i < 50; i += 1) {
    usePanelStore.getState().setHeight(PANEL_MIN_HEIGHT - 10 - i)
  }
  for (let i = 0; i < 50; i += 1) {
    usePanelStore.getState().setHeight(900 + i)
  }
  unsubPanel()

  assert.equal(
    storeNotifications,
    102,
    `Expected 102 non-duplicate Zustand notifications (got ${storeNotifications})`,
  )
  assert.equal(
    localStorageSetCount,
    102,
    `Expected 102 non-duplicate localStorage.setItem writes (got ${localStorageSetCount})`,
  )

  // =========================================================================
  // (b1) useDocumentDrag coalesces mousemove bursts to 1 callback/frame,
  //      cancels pending rAF on mouseup, blur, and unmount, and invokes onEnd once
  // =========================================================================
  const container = document.getElementById('root')!
  const root = createRoot(container)

  let moveEvents: number[] = []
  let endCalls = 0
  let startDragFn: (() => void) | null = null

  function DragHarness() {
    const { start } = useDocumentDrag(
      (ev) => {
        moveEvents.push(ev.clientY)
      },
      {
        cursor: 'ns-resize',
        onEnd: () => {
          endCalls += 1
        },
      },
    )
    startDragFn = start
    return React.createElement('div', { id: 'drag-harness' })
  }

  act(() => {
    root.render(React.createElement(DragHarness))
  })

  // Burst 1: 25 mousemoves in a single frame -> coalesced to 1 onMove with final clientY
  resetRafStats()
  moveEvents = []
  endCalls = 0
  act(() => {
    startDragFn!()
    for (let i = 0; i < 25; i += 1) {
      document.dispatchEvent(new dom.window.MouseEvent('mousemove', { clientY: 600 - i }))
    }
  })
  assert.equal(rafScheduleCount, 1, 'Expected 25 mousemoves in one frame to schedule 1 rAF')
  assert.equal(moveEvents.length, 0, 'Expected onMove not to run synchronously before rAF')

  act(() => {
    flushNextRafFrame()
  })
  assert.deepEqual(moveEvents, [576], 'Expected coalesced onMove with latest clientY')

  // Pending frame cancelled on mouseup, onEnd invoked once
  act(() => {
    document.dispatchEvent(new dom.window.MouseEvent('mousemove', { clientY: 500 }))
    document.dispatchEvent(new dom.window.MouseEvent('mouseup', { clientY: 500 }))
  })
  assert.equal(rafCancelCount, 1, 'Expected pending rAF to be cancelled on mouseup')
  assert.equal(endCalls, 1, 'Expected onEnd to be called once on mouseup')
  assert.equal(rafQueue.size, 0, 'Expected no leftover queued rAF after mouseup')

  // Pending frame cancelled on blur, onEnd invoked once
  resetRafStats()
  moveEvents = []
  endCalls = 0
  act(() => {
    startDragFn!()
    document.dispatchEvent(new dom.window.MouseEvent('mousemove', { clientY: 450 }))
    dom.window.dispatchEvent(new dom.window.Event('blur'))
  })
  assert.equal(rafCancelCount, 1, 'Expected pending rAF to be cancelled on blur')
  assert.equal(endCalls, 1, 'Expected onEnd to be called once on blur')
  assert.equal(rafQueue.size, 0, 'Expected no leftover queued rAF after blur')

  // Pending frame cancelled on unmount without invoking onEnd
  resetRafStats()
  moveEvents = []
  endCalls = 0
  act(() => {
    startDragFn!()
    document.dispatchEvent(new dom.window.MouseEvent('mousemove', { clientY: 420 }))
  })
  assert.equal(rafQueue.size, 1, 'Expected 1 pending rAF before unmount')
  act(() => {
    root.render(null)
  })
  assert.equal(rafCancelCount, 1, 'Expected pending rAF to be cancelled on unmount')
  assert.equal(rafQueue.size, 0, 'Expected no leftover queued rAF after unmount')
  assert.equal(endCalls, 0, 'Expected unmount cleanup not to invoke onEnd')

  // =========================================================================
  // (b2) BottomPanel resize drag: local preview per rAF, 0 store/storage writes
  //      during drag, 1 commit + 1 localStorage.setItem on mouseup, Escape reverts
  // =========================================================================
  usePanelStore.setState({ open: true, tab: 'output', height: 220, references: [] })
  useDebugStore.setState({ consoleLines: [], status: 'idle' })

  let bottomPanelRenders = 0
  function renderBottomPanel() {
    act(() => {
      root.render(
        React.createElement(
          TooltipProvider,
          null,
          React.createElement(
            Profiler,
            {
              id: 'BottomPanel',
              onRender: () => {
                bottomPanelRenders += 1
              },
            },
            React.createElement(BottomPanelBody),
          ),
        ),
      )
    })
  }

  renderBottomPanel()

  const panelEl = document.querySelector('[data-testid="bottom-panel"]') as HTMLElement | null
  const handleEl = document.querySelector('[data-testid="bottom-panel-resize-handle"]') as HTMLElement | null
  assert.ok(panelEl, 'Expected BottomPanel root element to be mounted')
  assert.ok(handleEl, 'Expected BottomPanel resize handle to be mounted')

  resetRafStats()
  localStorageSetCount = 0
  let dragStoreNotifications = 0
  const unsubDrag = usePanelStore.subscribe(() => {
    dragStoreNotifications += 1
  })
  const rendersBeforeDrag = bottomPanelRenders

  // Simulate mousedown on resize handle + 30 rapid mousemoves across 2 frames
  act(() => {
    handleEl.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    for (let i = 0; i < 15; i += 1) {
      document.dispatchEvent(new dom.window.MouseEvent('mousemove', { clientY: 750 - i * 5 }))
    }
  })
  act(() => {
    flushNextRafFrame()
  })
  // During drag: local DOM height previews clamped value (1000 - (750 - 70) = 320), store & localStorage untouched
  assert.equal(panelEl.style.height, '320px', `Expected preview height 320px during drag, got ${panelEl.style.height}`)
  assert.equal(dragStoreNotifications, 0, 'Expected 0 Zustand notifications during drag')
  assert.equal(localStorageSetCount, 0, 'Expected 0 localStorage writes during drag')

  // Second burst hitting max clamp (innerHeight=1000, max=550 -> clientY <= 450)
  act(() => {
    for (let i = 0; i < 15; i += 1) {
      document.dispatchEvent(new dom.window.MouseEvent('mousemove', { clientY: 400 - i * 10 }))
    }
  })
  act(() => {
    flushNextRafFrame()
  })
  assert.equal(panelEl.style.height, '550px', `Expected clamped preview height 550px, got ${panelEl.style.height}`)
  assert.equal(dragStoreNotifications, 0, 'Expected still 0 Zustand notifications during drag')
  assert.equal(localStorageSetCount, 0, 'Expected still 0 localStorage writes during drag')
  assert.equal(
    bottomPanelRenders,
    rendersBeforeDrag,
    'Expected 0 BottomPanel React re-renders during drag preview',
  )

  // Release -> commits final clamped height once
  act(() => {
    document.dispatchEvent(new dom.window.MouseEvent('mouseup', { clientY: 260 }))
  })
  unsubDrag()

  assert.equal(usePanelStore.getState().height, 550, 'Expected store height to commit to 550 on mouseup')
  assert.equal(dragStoreNotifications, 1, 'Expected exactly 1 Zustand notification on drag release')
  assert.equal(localStorageSetCount, 1, 'Expected exactly 1 localStorage.setItem write on drag release')

  // Escape during drag reverts preview height to committed store height with 0 writes
  localStorageSetCount = 0
  let cancelStoreNotifications = 0
  const unsubCancel = usePanelStore.subscribe(() => {
    cancelStoreNotifications += 1
  })
  act(() => {
    handleEl.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    document.dispatchEvent(new dom.window.MouseEvent('mousemove', { clientY: 700 }))
    flushNextRafFrame()
  })
  assert.equal(panelEl.style.height, '300px', 'Expected preview height 300px before Escape')
  act(() => {
    document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape' }))
  })
  unsubCancel()
  assert.equal(panelEl.style.height, '550px', 'Expected Escape to revert preview height to committed store height')
  assert.equal(usePanelStore.getState().height, 550)
  assert.equal(cancelStoreNotifications, 0, 'Expected 0 Zustand notifications on Escape cancel')
  assert.equal(localStorageSetCount, 0, 'Expected 0 localStorage writes on Escape cancel')

  // =========================================================================
  // (c) Appending 50 consoleLines while closed (or on non-console tab) triggers
  //     zero BottomPanel re-renders; switching to debug-console enables Clear
  // =========================================================================
  // Case 1: Panel closed
  act(() => {
    usePanelStore.setState({ open: false, tab: 'debug-console' })
    useDebugStore.setState({ consoleLines: [] })
  })
  const rendersWhenClosed = bottomPanelRenders
  act(() => {
    for (let i = 0; i < 50; i += 1) {
      useDebugStore.getState().addConsoleLine({ kind: 'out', text: `closed line ${i}` })
    }
  })
  assert.equal(
    bottomPanelRenders,
    rendersWhenClosed,
    `Expected 0 BottomPanel re-renders when appending 50 consoleLines while closed (got ${bottomPanelRenders - rendersWhenClosed})`,
  )

  // Case 2: Panel open on non-console tab ('output')
  act(() => {
    usePanelStore.setState({ open: true, tab: 'output' })
  })
  const rendersOnOutputTab = bottomPanelRenders
  act(() => {
    for (let i = 0; i < 50; i += 1) {
      useDebugStore.getState().addConsoleLine({ kind: 'out', text: `output-tab line ${i}` })
    }
  })
  assert.equal(
    bottomPanelRenders,
    rendersOnOutputTab,
    `Expected 0 BottomPanel re-renders when appending 50 consoleLines on non-console tab (got ${bottomPanelRenders - rendersOnOutputTab})`,
  )

  // Case 3: Switching to debug-console shows Clear button enabled because lines exist
  await act(async () => {
    usePanelStore.setState({ open: true, tab: 'debug-console' })
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
  const clearBtn = Array.from(document.querySelectorAll('button')).find((btn) =>
    btn.getAttribute('aria-label')?.toLowerCase().includes('console')
    || btn.getAttribute('aria-label')?.includes('控制台'),
  ) as HTMLButtonElement | undefined
  assert.ok(clearBtn, 'Expected debug console clear button to be rendered')
  assert.equal(clearBtn.disabled, false, 'Expected debug console clear button to be enabled when lines exist')

  // Appending more lines keeps Clear button enabled; clearing console disables it
  act(() => {
    for (let i = 0; i < 20; i += 1) {
      useDebugStore.getState().addConsoleLine({ kind: 'out', text: `more line ${i}` })
    }
  })
  assert.equal(clearBtn.disabled, false, 'Expected debug console clear button to remain enabled')

  // Clearing console disables the button
  act(() => {
    useDebugStore.getState().clearConsole()
  })
  assert.equal(clearBtn.disabled, true, 'Expected debug console clear button to be disabled after clearConsole()')

  // Case 4: Replacing references with a new array of the same length does not re-render BottomPanel
  act(() => {
    usePanelStore.setState({
      open: true,
      tab: 'output',
      references: [{ line: 1, column: 1, preview: 'a' }],
    })
  })
  const rendersWithOneRef = bottomPanelRenders
  act(() => {
    usePanelStore.setState({
      references: [{ line: 2, column: 3, preview: 'b' }],
    })
  })
  assert.equal(
    bottomPanelRenders,
    rendersWithOneRef,
    'Expected 0 BottomPanel re-renders when references array identity changes with same length',
  )

  // =========================================================================
  // (d) BottomPanel lightweight shell: closed state renders hidden placeholder
  //     only, and first open asynchronously mounts BottomPanelBody
  // =========================================================================
  act(() => {
    root.render(null)
  })
  usePanelStore.setState({ open: false, tab: 'output', height: 220, references: [] })
  act(() => {
    root.render(
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(BottomPanel),
      ),
    )
  })
  const closedPlaceholder = document.querySelector('[data-testid="bottom-panel"]') as HTMLElement | null
  assert.ok(closedPlaceholder, 'Expected BottomPanel shell to render hidden placeholder when closed')
  assert.ok(closedPlaceholder.className.includes('hidden'), 'Expected closed placeholder to have hidden class')
  assert.equal(closedPlaceholder.style.height, '0px', 'Expected closed placeholder height to be 0px')
  assert.equal(
    document.querySelector('[data-testid="bottom-panel-resize-handle"]'),
    null,
    'Expected BottomPanelBody resize handle not to be mounted while closed',
  )

  await act(async () => {
    usePanelStore.setState({ open: true })
    await new Promise((resolve) => setTimeout(resolve, 30))
  })
  const openedPanel = document.querySelector('[data-testid="bottom-panel"]') as HTMLElement | null
  const openedHandle = document.querySelector('[data-testid="bottom-panel-resize-handle"]') as HTMLElement | null
  assert.ok(openedPanel, 'Expected BottomPanel root element after first open')
  assert.ok(openedHandle, 'Expected BottomPanelBody to mount asynchronously on first open')

  act(() => {
    root.unmount()
  })

  console.log('PASS  bottom panel drag rAF coalescing, clamped setHeight dedupe, narrowed debug/reference subscriptions, and lazy shell gating')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
