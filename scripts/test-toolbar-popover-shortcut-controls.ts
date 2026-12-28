import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import {
  computePopoverPosition,
  isTriggerVisibleInViewport,
} from '../src/hooks/use-popover'

const require = createRequire(import.meta.url)

// Set up JSDOM + tracked localStorage + manual rAF queue BEFORE importing React components.
const { JSDOM } = require('jsdom') as {
  JSDOM: new (html: string, options?: { url?: string }) => {
    window: Window & typeof globalThis
  }
}

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/',
})

class MockPointerEvent extends dom.window.MouseEvent {
  readonly pointerId: number
  constructor(type: string, init: MouseEventInit & { pointerId?: number } = {}) {
    super(type, init)
    this.pointerId = init.pointerId ?? 1
  }
}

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

// Track window.resize listener registrations
let windowResizeAddCount = 0
let windowResizeRemoveCount = 0
const origWinAdd = dom.window.addEventListener.bind(dom.window)
const origWinRemove = dom.window.removeEventListener.bind(dom.window)
dom.window.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
  if (type === 'resize') windowResizeAddCount += 1
  return origWinAdd(type, listener, options)
}) as typeof dom.window.addEventListener
dom.window.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
  if (type === 'resize') windowResizeRemoveCount += 1
  return origWinRemove(type, listener, options)
}) as typeof dom.window.removeEventListener

// Mock ResizeObserver with manual trigger support
interface MockResizeObserverInstance {
  callback: ResizeObserverCallback
  observed: Set<Element>
  disconnected: boolean
  trigger: () => void
}
const activeResizeObservers: MockResizeObserverInstance[] = []

class MockResizeObserver {
  private readonly record: MockResizeObserverInstance
  constructor(callback: ResizeObserverCallback) {
    this.record = {
      callback,
      observed: new Set<Element>(),
      disconnected: false,
      trigger: () => {
        if (this.record.disconnected) return
        this.record.callback([], this as unknown as ResizeObserver)
      },
    }
    activeResizeObservers.push(this.record)
  }
  observe(target: Element) {
    this.record.observed.add(target)
  }
  unobserve(target: Element) {
    this.record.observed.delete(target)
  }
  disconnect() {
    this.record.disconnected = true
    this.record.observed.clear()
  }
}

Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true })
Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true })
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true })
Object.defineProperty(globalThis, 'HTMLElement', { value: dom.window.HTMLElement, configurable: true })
Object.defineProperty(globalThis, 'Element', { value: dom.window.Element, configurable: true })
Object.defineProperty(globalThis, 'MouseEvent', { value: dom.window.MouseEvent, configurable: true })
Object.defineProperty(globalThis, 'PointerEvent', { value: MockPointerEvent, configurable: true })
Object.defineProperty(dom.window, 'PointerEvent', { value: MockPointerEvent, configurable: true })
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
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

async function main() {
  const documentShortcutsPath = '../src/lightweight-office/document-shortcuts'
  const tooltipPath = '../src/components/ui/tooltip'
  const { clampAndSnapShortcutPosition, ShortcutFloatButton } = (await import(documentShortcutsPath)) as {
    clampAndSnapShortcutPosition: (
      x: number,
      y: number,
      containerWidth: number,
      containerHeight: number,
      buttonWidth: number,
      buttonHeight: number,
    ) => { x: number; y: number }
    ShortcutFloatButton: React.ComponentType<{ onClick: () => void }>
  }
  const { TooltipProvider } = (await import(tooltipPath)) as {
    TooltipProvider: React.ComponentType<{ children?: React.ReactNode }>
  }

  // 1. Popover fits below trigger without clamping
  {
    const pos = computePopoverPosition({
      triggerRect: { left: 140, top: 200, right: 340, bottom: 236, width: 200, height: 36 },
      popoverHeight: 240,
      viewportWidth: 1280,
      viewportHeight: 800,
      minWidth: 256,
    })
    assert.deepEqual(pos, { left: 140, top: 240, width: 256 })
    assert.equal('maxHeight' in pos, false)
  }

  // 2. Popover flips above trigger when space below is tight but space above fits
  {
    const triggerRect = { left: 100, top: 620, right: 300, bottom: 656, width: 200, height: 36 }
    const pos = computePopoverPosition({
      triggerRect,
      popoverHeight: 240,
      viewportWidth: 1280,
      viewportHeight: 800,
      minWidth: 256,
    })
    assert.equal(pos.top, 620 - 4 - 240)
    assert.equal(pos.maxHeight, undefined)
    assert.ok(pos.top + 240 <= triggerRect.top - 4, 'above placement must not overlap trigger')
  }

  // 3. Tight viewport: neither side fits full height, more space below -> clamp below with maxHeight
  {
    const triggerRect = { left: 80, top: 140, right: 280, bottom: 176, width: 200, height: 36 }
    const pos = computePopoverPosition({
      triggerRect,
      popoverHeight: 300,
      viewportWidth: 1024,
      viewportHeight: 400,
      minWidth: 256,
    })
    assert.equal(pos.top, 180)
    assert.equal(pos.maxHeight, 208)
    assert.ok(pos.top >= triggerRect.bottom + 4, 'below clamp must not overlap trigger')
    assert.ok(pos.top + (pos.maxHeight ?? 0) <= 400 - 12, 'below clamp must stay inside viewport')
  }

  // 4. Tight viewport: neither side fits full height, more space above -> clamp above with maxHeight
  {
    const triggerRect = { left: 80, top: 240, right: 280, bottom: 276, width: 200, height: 36 }
    const pos = computePopoverPosition({
      triggerRect,
      popoverHeight: 300,
      viewportWidth: 1024,
      viewportHeight: 400,
      minWidth: 256,
    })
    assert.equal(pos.top, 12)
    assert.equal(pos.maxHeight, 224)
    assert.ok(pos.top + (pos.maxHeight ?? 0) <= triggerRect.top - 4, 'above clamp must not overlap trigger')
    assert.ok(pos.top >= 12, 'above clamp must stay within top padding')
  }

  // 5. Horizontal clamping & fixed width mode (PdfToolbar)
  {
    const pos = computePopoverPosition({
      triggerRect: { left: 320, top: 40, right: 420, bottom: 68, width: 100, height: 28 },
      popoverHeight: 200,
      viewportWidth: 360,
      viewportHeight: 600,
      minWidth: 236,
      matchTriggerWidth: false,
      padding: 8,
    })
    assert.equal(pos.width, 236)
    assert.equal(pos.left, 360 - 236 - 8)
    assert.equal(pos.top, 72)
  }

  // 6. Trigger visibility / scroll-out detection
  {
    const visible = { left: 100, top: 100, right: 200, bottom: 136, width: 100, height: 36 }
    assert.equal(isTriggerVisibleInViewport(visible, 1280, 800), true)

    const partial = { left: -20, top: 10, right: 80, bottom: 46, width: 100, height: 36 }
    assert.equal(isTriggerVisibleInViewport(partial, 1280, 800), true)

    const scrolledAbove = { left: 100, top: -40, right: 200, bottom: 0, width: 100, height: 40 }
    assert.equal(isTriggerVisibleInViewport(scrolledAbove, 1280, 800), false)

    const scrolledBelow = { left: 100, top: 800, right: 200, bottom: 836, width: 100, height: 36 }
    assert.equal(isTriggerVisibleInViewport(scrolledBelow, 1280, 800), false)

    const scrolledLeft = { left: -120, top: 100, right: -10, bottom: 136, width: 110, height: 36 }
    assert.equal(isTriggerVisibleInViewport(scrolledLeft, 1280, 800), false)

    const scrolledRight = { left: 1280, top: 100, right: 1380, bottom: 136, width: 100, height: 36 }
    assert.equal(isTriggerVisibleInViewport(scrolledRight, 1280, 800), false)

    const collapsed = { left: 100, top: 100, right: 100, bottom: 100, width: 0, height: 0 }
    assert.equal(isTriggerVisibleInViewport(collapsed, 1280, 800), false)
  }

  // 7. ShortcutFloatButton clamping and edge snapping bounds
  {
    // Interior coordinates stay unchanged
    assert.deepEqual(clampAndSnapShortcutPosition(200, 150, 1000, 600, 100, 32), { x: 200, y: 150 })

    // Persisted off-screen coordinates after viewport shrink clamp inside visible bounds
    const shrunk = clampAndSnapShortcutPosition(1400, 900, 640, 420, 96, 32)
    assert.equal(shrunk.x, 640 - 96)
    assert.equal(shrunk.y, 420 - 32 - 8)

    // Negative coordinates clamp and snap to top-left safe bounds
    assert.deepEqual(clampAndSnapShortcutPosition(-50, -20, 800, 600, 100, 32), { x: 0, y: 8 })

    // Within SNAP_DISTANCE (12px) snaps to edges
    assert.deepEqual(clampAndSnapShortcutPosition(10, 18, 800, 600, 100, 32), { x: 0, y: 8 })

    // Tiny container smaller than button never produces negative coordinates
    const tiny = clampAndSnapShortcutPosition(50, 50, 40, 20, 100, 32)
    assert.equal(tiny.x, 0)
    assert.equal(tiny.y, 0)
  }

  // Helper to mount ShortcutFloatButton inside a parent container with instrumented geometry reads
  function mountFloatButton(options: {
    initialPosition?: { x: number; y: number } | null
    containerWidth?: number
    containerHeight?: number
    parentLeft?: number
    parentTop?: number
    buttonWidth?: number
    buttonHeight?: number
  } = {}) {
    storageMap.clear()
    localStorageSetCount = 0
    if (options.initialPosition) {
      storageMap.set('officeagentic-shortcut-position', JSON.stringify(options.initialPosition))
    }

    const state = {
      containerWidth: options.containerWidth ?? 1000,
      containerHeight: options.containerHeight ?? 600,
      parentLeft: options.parentLeft ?? 20,
      parentTop: options.parentTop ?? 40,
      buttonWidth: options.buttonWidth ?? 100,
      buttonHeight: options.buttonHeight ?? 32,
      layoutReads: 0,
      clicks: 0,
    }

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)

    // Instrument parent geometry getters before mounting child
    Object.defineProperty(host, 'clientWidth', {
      configurable: true,
      get() {
        state.layoutReads += 1
        return state.containerWidth
      },
    })
    Object.defineProperty(host, 'clientHeight', {
      configurable: true,
      get() {
        state.layoutReads += 1
        return state.containerHeight
      },
    })
    host.getBoundingClientRect = () => {
      state.layoutReads += 1
      return {
        left: state.parentLeft,
        top: state.parentTop,
        right: state.parentLeft + state.containerWidth,
        bottom: state.parentTop + state.containerHeight,
        width: state.containerWidth,
        height: state.containerHeight,
        x: state.parentLeft,
        y: state.parentTop,
        toJSON() { return {} },
      } as DOMRect
    }

    act(() => {
      root.render(
        React.createElement(
          TooltipProvider,
          null,
          React.createElement(ShortcutFloatButton, {
            onClick: () => {
              state.clicks += 1
            },
          }),
        ),
      )
    })

    const button = host.querySelector('[data-testid="open-shortcut-settings"]') as HTMLButtonElement | null
    assert.ok(button, 'Expected ShortcutFloatButton to mount')

    const capturedPointers = new Set<number>()
    button.setPointerCapture = (pointerId: number) => {
      capturedPointers.add(pointerId)
    }
    button.hasPointerCapture = (pointerId: number) => capturedPointers.has(pointerId)
    button.releasePointerCapture = (pointerId: number) => {
      capturedPointers.delete(pointerId)
    }

    Object.defineProperty(button, 'offsetWidth', {
      configurable: true,
      get() {
        state.layoutReads += 1
        return state.buttonWidth
      },
    })
    Object.defineProperty(button, 'offsetHeight', {
      configurable: true,
      get() {
        state.layoutReads += 1
        return state.buttonHeight
      },
    })
    button.getBoundingClientRect = () => {
      state.layoutReads += 1
      const pos = options.initialPosition
      const left = pos
        ? state.parentLeft + pos.x
        : state.parentLeft + state.containerWidth - 12 - state.buttonWidth
      const top = pos
        ? state.parentTop + pos.y
        : state.parentTop + state.containerHeight - 48 - state.buttonHeight
      return {
        left,
        top,
        right: left + state.buttonWidth,
        bottom: top + state.buttonHeight,
        width: state.buttonWidth,
        height: state.buttonHeight,
        x: left,
        y: top,
        toJSON() { return {} },
      } as DOMRect
    }

    const unmount = () => {
      act(() => {
        root.unmount()
      })
      host.remove()
    }

    return { host, button, state, unmount }
  }

  // 8. Drag burst of 30 pointermove events: 0 layout reads during move, <= 1 rAF per tick,
  //    translate3d transform writes, and 1 localStorage commit on pointerup
  {
    resetRafStats()
    const { button, state, unmount } = mountFloatButton({
      initialPosition: { x: 200, y: 150 },
      containerWidth: 1000,
      containerHeight: 600,
      parentLeft: 20,
      parentTop: 40,
      buttonWidth: 100,
      buttonHeight: 32,
    })

    // Initial positioned render uses translate3d instead of left/top coordinates
    assert.equal(button.style.left, '0px')
    assert.equal(button.style.top, '0px')
    assert.equal(button.style.transform, 'translate3d(200px, 150px, 0)')

    // Pointer down measures bounds once
    // button rect starts at (20+200=220, 40+150=190); pointer down at (230, 200) -> offset (10, 10)
    state.layoutReads = 0
    localStorageSetCount = 0
    resetRafStats()
    act(() => {
      button.dispatchEvent(
        new MockPointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerId: 7,
          clientX: 230,
          clientY: 200,
        }),
      )
    })
    assert.ok(state.layoutReads > 0, 'Expected pointerdown to measure bounds once')

    // Burst of 30 pointermove events -> 0 layout reads, at most 1 rAF scheduled, 0 storage writes
    state.layoutReads = 0
    act(() => {
      for (let i = 1; i <= 30; i += 1) {
        button.dispatchEvent(
          new MockPointerEvent('pointermove', {
            bubbles: true,
            cancelable: true,
            pointerId: 7,
            clientX: 230 + i * 5,
            clientY: 200 + i * 3,
          }),
        )
      }
    })
    assert.equal(state.layoutReads, 0, `Expected 0 layout reads during 30 pointermove events, got ${state.layoutReads}`)
    assert.equal(rafScheduleCount, 1, `Expected at most 1 rAF scheduled for 30 pointermoves, got ${rafScheduleCount}`)
    assert.equal(localStorageSetCount, 0, 'Expected 0 localStorage writes during drag')

    // Flush the animation frame -> still 0 layout reads, transform updated to final burst coordinates
    // Last pointer: (230 + 150 = 380, 200 + 90 = 290) -> rel = (380 - 20 - 10 = 350, 290 - 40 - 10 = 240)
    act(() => {
      flushNextRafFrame()
    })
    assert.equal(state.layoutReads, 0, 'Expected 0 layout reads inside drag rAF callback')
    assert.equal(button.style.transform, 'translate3d(350px, 240px, 0)')
    assert.equal(button.style.left, '0px')
    assert.equal(button.style.top, '0px')
    assert.equal(localStorageSetCount, 0, 'Expected 0 localStorage writes before pointerup')

    // Pending move followed immediately by pointerup before rAF fires:
    // must cancel pending rAF, compute final clamped position with 0 layout reads, apply transform, and persist once
    act(() => {
      button.dispatchEvent(
        new MockPointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 7,
          clientX: 450,
          clientY: 310,
        }),
      )
      button.dispatchEvent(
        new MockPointerEvent('pointerup', {
          bubbles: true,
          cancelable: true,
          pointerId: 7,
          clientX: 450,
          clientY: 310,
        }),
      )
    })
    assert.equal(rafCancelCount, 1, 'Expected pending drag rAF to be cancelled on pointerup')
    assert.equal(rafQueue.size, 0, 'Expected no leftover drag rAF after pointerup')
    assert.equal(state.layoutReads, 0, 'Expected 0 layout reads during pointerup flush')
    // Final rel: (450 - 20 - 10 = 420, 310 - 40 - 10 = 260)
    assert.equal(button.style.transform, 'translate3d(420px, 260px, 0)')
    assert.equal(localStorageSetCount, 1, 'Expected exactly 1 localStorage write on pointerup')
    assert.equal(
      storageMap.get('officeagentic-shortcut-position'),
      JSON.stringify({ x: 420, y: 260 }),
    )

    unmount()
  }

  // 9. First-time drag from position === null preserves default placement until DRAG_THRESHOLD_PX
  {
    resetRafStats()
    const { button, state, unmount } = mountFloatButton({
      initialPosition: null,
      containerWidth: 1000,
      containerHeight: 600,
      parentLeft: 0,
      parentTop: 0,
      buttonWidth: 100,
      buttonHeight: 32,
    })

    assert.equal(button.style.right, '12px')
    assert.equal(button.style.bottom, '48px')
    assert.equal(button.style.transform, '')

    // Button default rect is (888, 520); pointer down at (898, 530) -> offset (10, 10)
    act(() => {
      button.dispatchEvent(
        new MockPointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerId: 3,
          clientX: 898,
          clientY: 530,
        }),
      )
      // Sub-threshold move (2px < 4px)
      button.dispatchEvent(
        new MockPointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 3,
          clientX: 900,
          clientY: 530,
        }),
      )
    })
    assert.equal(rafScheduleCount, 0, 'Sub-threshold move must not schedule rAF')
    assert.equal(button.style.right, '12px')
    assert.equal(button.style.bottom, '48px')

    // Exceed threshold -> transitions to left:0, top:0, right:auto, bottom:auto + translate3d
    state.layoutReads = 0
    act(() => {
      button.dispatchEvent(
        new MockPointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 3,
          clientX: 510,
          clientY: 310,
        }),
      )
    })
    assert.equal(state.layoutReads, 0)
    assert.equal(rafScheduleCount, 1)
    act(() => {
      flushNextRafFrame()
    })
    assert.equal(button.style.left, '0px')
    assert.equal(button.style.top, '0px')
    assert.equal(button.style.right, 'auto')
    assert.equal(button.style.bottom, 'auto')
    assert.equal(button.style.transform, 'translate3d(500px, 300px, 0)')

    // Unmount during active drag with pending rAF cancels pending rAF
    resetRafStats()
    act(() => {
      button.dispatchEvent(
        new MockPointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 3,
          clientX: 410,
          clientY: 260,
        }),
      )
    })
    assert.equal(rafQueue.size, 1)
    unmount()
    assert.equal(rafCancelCount, 1, 'Expected unmount to cancel pending drag rAF')
    assert.equal(rafQueue.size, 0)
  }

  // 10. ResizeObserver availability skips duplicate window.resize listener and coalesces notifications into 1 rAF
  {
    activeResizeObservers.length = 0
    windowResizeAddCount = 0
    windowResizeRemoveCount = 0
    resetRafStats()

    const { host, button, state, unmount } = mountFloatButton({
      initialPosition: { x: 800, y: 500 },
      containerWidth: 1000,
      containerHeight: 600,
      buttonWidth: 100,
      buttonHeight: 32,
    })

    assert.equal(
      windowResizeAddCount,
      0,
      `Expected 0 window.resize listeners when ResizeObserver is available, got ${windowResizeAddCount}`,
    )
    assert.equal(activeResizeObservers.length, 1, 'Expected exactly 1 ResizeObserver instance')
    assert.equal(activeResizeObservers[0]!.observed.has(host), true, 'Expected ResizeObserver to observe parent')

    // Shrink container and fire 10 rapid ResizeObserver callbacks -> coalesced into 1 rAF
    state.containerWidth = 500
    state.containerHeight = 300
    state.layoutReads = 0
    resetRafStats()
    act(() => {
      for (let i = 0; i < 10; i += 1) {
        activeResizeObservers[0]!.trigger()
      }
    })
    assert.equal(rafScheduleCount, 1, `Expected 10 resize notifications to schedule 1 rAF, got ${rafScheduleCount}`)
    assert.equal(state.layoutReads, 0, 'Expected resize reclamp to defer layout reads until rAF')

    act(() => {
      flushNextRafFrame()
    })
    // Clamped to (500 - 100 = 400, 300 - 32 - 8 = 260)
    assert.equal(button.style.transform, 'translate3d(400px, 260px, 0)')

    // Pending resize rAF is cancelled on unmount and observer is disconnected
    resetRafStats()
    act(() => {
      activeResizeObservers[0]!.trigger()
    })
    assert.equal(rafQueue.size, 1)
    unmount()
    assert.equal(rafCancelCount, 1, 'Expected pending resize rAF to be cancelled on unmount')
    assert.equal(activeResizeObservers[0]!.disconnected, true, 'Expected ResizeObserver to disconnect on unmount')
    assert.equal(windowResizeRemoveCount, 0)
  }

  // 11. Fallback to frame-coalesced window.resize only when ResizeObserver is unavailable
  {
    const prevGlobalRO = globalThis.ResizeObserver
    const prevWinRO = dom.window.ResizeObserver
    Object.defineProperty(globalThis, 'ResizeObserver', { value: undefined, configurable: true, writable: true })
    Object.defineProperty(dom.window, 'ResizeObserver', { value: undefined, configurable: true, writable: true })
    try {
      windowResizeAddCount = 0
      windowResizeRemoveCount = 0
      resetRafStats()

      const { button, state, unmount } = mountFloatButton({
        initialPosition: { x: 800, y: 500 },
        containerWidth: 1000,
        containerHeight: 600,
        buttonWidth: 100,
        buttonHeight: 32,
      })

      assert.equal(windowResizeAddCount, 1, 'Expected 1 fallback window.resize listener when ResizeObserver is absent')

      state.containerWidth = 450
      state.containerHeight = 250
      resetRafStats()
      act(() => {
        for (let i = 0; i < 6; i += 1) {
          dom.window.dispatchEvent(new dom.window.Event('resize'))
        }
      })
      assert.equal(rafScheduleCount, 1, 'Expected fallback window.resize events to coalesce into 1 rAF')
      act(() => {
        flushNextRafFrame()
      })
      // Clamped to (450 - 100 = 350, 250 - 32 - 8 = 210)
      assert.equal(button.style.transform, 'translate3d(350px, 210px, 0)')

      // Cleanup removes fallback listener and cancels pending resize rAF
      resetRafStats()
      act(() => {
        dom.window.dispatchEvent(new dom.window.Event('resize'))
      })
      assert.equal(rafQueue.size, 1)
      unmount()
      assert.equal(rafCancelCount, 1, 'Expected fallback resize rAF to be cancelled on unmount')
      assert.equal(windowResizeRemoveCount, 1, 'Expected fallback window.resize listener to be removed on unmount')
    } finally {
      Object.defineProperty(globalThis, 'ResizeObserver', { value: prevGlobalRO, configurable: true, writable: true })
      Object.defineProperty(dom.window, 'ResizeObserver', { value: prevWinRO, configurable: true, writable: true })
    }
  }

  console.log('toolbar, popover, and shortcut controls unit tests: ok')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
