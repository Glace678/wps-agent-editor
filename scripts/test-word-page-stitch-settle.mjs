import assert from 'node:assert/strict'
import {
  SETTLE_FRAMES,
  restoreStitchGapOnExit,
  startScrollAnchorSettle,
} from '../src/lightweight-office/components/WordPageStitch'

function installRafHarness() {
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  let nextId = 1
  let scheduled = 0
  const queue = new Map()

  globalThis.requestAnimationFrame = (cb) => {
    const id = nextId++
    scheduled += 1
    queue.set(id, cb)
    return id
  }

  globalThis.cancelAnimationFrame = (id) => {
    queue.delete(id)
  }

  const stepFrame = () => {
    if (queue.size === 0) return false
    const entries = Array.from(queue.entries())
    queue.clear()
    for (const [, cb] of entries) {
      cb(16)
    }
    return true
  }

  const drain = (limit = SETTLE_FRAMES + 50) => {
    let frames = 0
    while (frames < limit && stepFrame()) {
      frames += 1
    }
    return frames
  }

  const restore = () => {
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }

  return {
    pendingCount: () => queue.size,
    totalScheduled: () => scheduled,
    stepFrame,
    drain,
    restore,
  }
}

function createScrollFixture(options) {
  const minTop = options.minScrollTop ?? 0
  let currentScrollTop = options.initialScrollTop
  let connected = options.connected ?? true
  let rectReads = 0

  const scrollEl = {
    get scrollTop() {
      return currentScrollTop
    },
    set scrollTop(value) {
      if (options.clampScrollTop) {
        currentScrollTop = options.clampScrollTop(value, currentScrollTop)
      } else {
        currentScrollTop = Math.min(options.maxScrollTop, Math.max(minTop, value))
      }
    },
    getBoundingClientRect: () => ({ top: 100 }),
  }

  const pageEl = {
    getBoundingClientRect: () => {
      rectReads += 1
      const top = options.getPageTop
        ? options.getPageTop(currentScrollTop, rectReads)
        : 100 - currentScrollTop
      return { top }
    },
  }

  const host = {
    get isConnected() {
      return connected
    },
    querySelector: (selector) =>
      selector === '.superdoc-page[data-page-index="0"]' ? pageEl : null,
  }

  return {
    host,
    scrollEl,
    getScrollTop: () => currentScrollTop,
    setConnected: (next) => {
      connected = next
    },
  }
}

// 1. Clamped at scrollTop = 0 (negative drift cannot move scrollTop): stops after 1 frame.
{
  const raf = installRafHarness()
  try {
    const fixture = createScrollFixture({
      initialScrollTop: 0,
      maxScrollTop: 1000,
      // delta = (80 - 100) = -20; anchorDelta = 0 => drift = -20
      getPageTop: (scrollTop) => 80 - scrollTop,
    })
    const rafHandleRef = { current: null }
    let refreshCount = 0

    startScrollAnchorSettle({
      host: fixture.host,
      scrollEl: fixture.scrollEl,
      upperIndex: 0,
      anchorDelta: 0,
      scheduleRefresh: () => {
        refreshCount += 1
      },
      rafHandleRef,
    })

    const frames = raf.drain()
    assert.equal(frames, 1, 'clamped scrollTop=0 must terminate after 1 frame')
    assert.equal(raf.pendingCount(), 0, 'no rAF callback should remain queued after clamp')
    assert.equal(rafHandleRef.current, null, 'settleRafRef must be cleared on clamp')
    assert.equal(refreshCount, 1, 'scheduleRefresh should still run once on clamped frame')
    assert.equal(fixture.getScrollTop(), 0)
  } finally {
    raf.restore()
  }
}

// 2. Clamped at max scrollTop (positive drift cannot move scrollTop): stops after 1 frame.
{
  const raf = installRafHarness()
  try {
    const fixture = createScrollFixture({
      initialScrollTop: 800,
      maxScrollTop: 800,
      // delta = (130 - 100) = +30; anchorDelta = 0 => drift = +30
      getPageTop: (scrollTop) => 930 - scrollTop,
    })
    const rafHandleRef = { current: null }
    let refreshCount = 0

    startScrollAnchorSettle({
      host: fixture.host,
      scrollEl: fixture.scrollEl,
      upperIndex: 0,
      anchorDelta: 0,
      scheduleRefresh: () => {
        refreshCount += 1
      },
      rafHandleRef,
    })

    const frames = raf.drain()
    assert.equal(frames, 1, 'clamped max scrollTop must terminate after 1 frame')
    assert.equal(raf.pendingCount(), 0)
    assert.equal(rafHandleRef.current, null)
    assert.equal(refreshCount, 1)
    assert.equal(fixture.getScrollTop(), 800)
  } finally {
    raf.restore()
  }
}

// 3. Fractional DPR subpixel clamp (< 0.5px actual movement): stops after 1 frame.
{
  const raf = installRafHarness()
  try {
    const fixture = createScrollFixture({
      initialScrollTop: 100,
      maxScrollTop: 1000,
      getPageTop: () => 125,
      clampScrollTop: (_nextValue, current) => current + 0.25,
    })
    const rafHandleRef = { current: null }
    let refreshCount = 0

    startScrollAnchorSettle({
      host: fixture.host,
      scrollEl: fixture.scrollEl,
      upperIndex: 0,
      anchorDelta: 0,
      scheduleRefresh: () => {
        refreshCount += 1
      },
      rafHandleRef,
    })

    const frames = raf.drain()
    assert.equal(frames, 1, 'subpixel movement below 0.5px must be treated as clamped')
    assert.equal(raf.pendingCount(), 0)
    assert.equal(rafHandleRef.current, null)
    assert.equal(refreshCount, 1)
  } finally {
    raf.restore()
  }
}

// 4. Normal movable scroll: corrects drift on frame 1 and completes within SETTLE_FRAMES.
{
  const raf = installRafHarness()
  try {
    const fixture = createScrollFixture({
      initialScrollTop: 200,
      maxScrollTop: 1000,
      // Content page is at 324: initial top = 324 - 200 = 124 (delta=24, drift=+24).
      // After scrollTop += 24 -> 224, top = 324 - 224 = 100 (delta=0, drift=0).
      getPageTop: (scrollTop) => 324 - scrollTop,
    })
    const rafHandleRef = { current: null }
    let refreshCount = 0

    startScrollAnchorSettle({
      host: fixture.host,
      scrollEl: fixture.scrollEl,
      upperIndex: 0,
      anchorDelta: 0,
      scheduleRefresh: () => {
        refreshCount += 1
      },
      rafHandleRef,
    })

    const frames = raf.drain()
    assert.equal(fixture.getScrollTop(), 224, 'movable scrollTop must be adjusted by drift')
    assert.equal(refreshCount, 1, 'scheduleRefresh should run when drift was corrected')
    assert.equal(frames, SETTLE_FRAMES, 'normal settle loop should run for SETTLE_FRAMES frames')
    assert.equal(raf.pendingCount(), 0)
    assert.equal(rafHandleRef.current, null)
  } finally {
    raf.restore()
  }
}

// 5. Persistent un-clamped drift on every frame: never exceeds SETTLE_FRAMES.
{
  const raf = installRafHarness()
  try {
    const fixture = createScrollFixture({
      initialScrollTop: 100,
      maxScrollTop: 100_000,
      // Always reports +12px drift regardless of current scrollTop
      getPageTop: () => 112,
    })
    const rafHandleRef = { current: null }
    let refreshCount = 0

    startScrollAnchorSettle({
      host: fixture.host,
      scrollEl: fixture.scrollEl,
      upperIndex: 0,
      anchorDelta: 0,
      scheduleRefresh: () => {
        refreshCount += 1
      },
      rafHandleRef,
    })

    const frames = raf.drain(SETTLE_FRAMES + 20)
    assert.equal(frames, SETTLE_FRAMES, 'persistent drift must stop at SETTLE_FRAMES')
    assert.equal(refreshCount, SETTLE_FRAMES)
    assert.equal(fixture.getScrollTop(), 100 + 12 * SETTLE_FRAMES)
    assert.equal(raf.pendingCount(), 0)
    assert.equal(rafHandleRef.current, null, 'settleRafRef must be cleared at SETTLE_FRAMES cap')
  } finally {
    raf.restore()
  }
}

// 6. Host disconnects mid-settle: terminates cleanly and clears handle.
{
  const raf = installRafHarness()
  try {
    const fixture = createScrollFixture({
      initialScrollTop: 200,
      maxScrollTop: 1000,
      getPageTop: (scrollTop) => 324 - scrollTop,
    })
    const rafHandleRef = { current: null }

    startScrollAnchorSettle({
      host: fixture.host,
      scrollEl: fixture.scrollEl,
      upperIndex: 0,
      anchorDelta: 0,
      scheduleRefresh: () => {},
      rafHandleRef,
    })

    assert.equal(raf.stepFrame(), true)
    assert.equal(fixture.getScrollTop(), 224)
    assert.notEqual(rafHandleRef.current, null)

    fixture.setConnected(false)
    assert.equal(raf.stepFrame(), true)
    assert.equal(raf.pendingCount(), 0, 'disconnected host must stop scheduling rAF')
    assert.equal(rafHandleRef.current, null, 'disconnected host must clear settleRafRef')
  } finally {
    raf.restore()
  }
}

// 7. Leaving vertical mode while stitched restores original virtualization.gap and clears originalRef.
{
  const virtualization = { enabled: true, gap: 0 }
  const fakeSuperdoc = {
    activeEditor: {
      presentationEditor: {
        getLayoutOptions: () => ({ layoutMode: 'vertical', virtualization }),
      },
    },
  }
  const originalRef = { current: { gap: 24, enabled: true } }

  const restored = restoreStitchGapOnExit(fakeSuperdoc, originalRef)
  assert.equal(restored, true, 'restoreStitchGapOnExit should restore original gap when stitched')
  assert.equal(virtualization.gap, 24, 'virtualization.gap must be restored to pre-stitch non-zero value')
  assert.equal(originalRef.current, null, 'originalRef must be cleared after stitch exit cleanup')

  // Calling again after cleanup is a safe no-op and does not mutate gap.
  virtualization.gap = 32
  const second = restoreStitchGapOnExit(fakeSuperdoc, originalRef)
  assert.equal(second, false, 'second exit cleanup with cleared originalRef must be a no-op')
  assert.equal(virtualization.gap, 32, 'no-op cleanup must not overwrite current gap')
}

// 8. Leaving vertical mode when original gap was undefined restores undefined cleanly.
{
  const virtualization = { enabled: true, gap: 0 }
  const fakeSuperdoc = {
    activeEditor: {
      presentationEditor: {
        getLayoutOptions: () => ({ layoutMode: 'book', virtualization }),
      },
    },
  }
  const originalRef = { current: { gap: undefined, enabled: undefined } }

  const restored = restoreStitchGapOnExit(fakeSuperdoc, originalRef)
  assert.equal(restored, true)
  assert.equal(virtualization.gap, undefined, 'undefined original gap must be restored as undefined')
  assert.equal(originalRef.current, null)
}

console.log('PASS WordPageStitch settle loop termination regression tests')
