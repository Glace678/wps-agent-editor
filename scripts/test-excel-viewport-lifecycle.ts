import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MAX_EXCEL_DEVICE_PIXEL_RATIO,
  createExcelHiddenEvictionController,
  createExcelLayoutSyncScheduler,
  createExcelZoomWheelCoalescer,
  createLatestFrameCoalescer,
  getCappedExcelDevicePixelRatio,
  releaseExcelCanvases,
} from '../src/lightweight-office/utils/excel-viewport-lifecycle'
import {
  registerExcelRenderingShell,
  scheduleCanvasDprResync,
} from '../src/lightweight-office/utils/fortune-rendering'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function createFakeRafQueue() {
  let nextId = 1
  const pending = new Map<number, FrameRequestCallback>()
  return {
    requestFrame(cb: FrameRequestCallback): number {
      const id = nextId++
      pending.set(id, cb)
      return id
    },
    cancelFrame(id: number): void {
      pending.delete(id)
    },
    pendingCount(): number {
      return pending.size
    },
    flushFrame(timestamp = 16): number {
      const entries = Array.from(pending.entries())
      pending.clear()
      for (const [, cb] of entries) {
        cb(timestamp)
      }
      return entries.length
    },
  }
}

// 1. DPR capping preserves 1x, 1.25x, 1.5x, 2x and bounds 3x/4x at 2x (<= 27.54 MiB for 1880x960).
assert.equal(MAX_EXCEL_DEVICE_PIXEL_RATIO, 2)
assert.equal(getCappedExcelDevicePixelRatio(1), 1)
assert.equal(getCappedExcelDevicePixelRatio(1.25), 1.25)
assert.equal(getCappedExcelDevicePixelRatio(1.5), 1.5)
assert.equal(getCappedExcelDevicePixelRatio(2), 2)
assert.equal(getCappedExcelDevicePixelRatio(3), 2)
assert.equal(getCappedExcelDevicePixelRatio(4), 2)
assert.equal(getCappedExcelDevicePixelRatio(0.5), 1)
assert.equal(getCappedExcelDevicePixelRatio(0), 1)
assert.equal(getCappedExcelDevicePixelRatio(Number.NaN), 1)

// Override scaleFactor takes precedence over window.devicePixelRatio, while invalid values fall back to window.devicePixelRatio.
{
  const prevWindow = globalThis.window
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: { devicePixelRatio: 1.5 },
  })
  try {
    assert.equal(getCappedExcelDevicePixelRatio(), 1.5)
    assert.equal(getCappedExcelDevicePixelRatio(undefined), 1.5)
    assert.equal(getCappedExcelDevicePixelRatio(0), 1.5)
    assert.equal(getCappedExcelDevicePixelRatio(-2), 1.5)
    assert.equal(getCappedExcelDevicePixelRatio(Number.NaN), 1.5)
    assert.equal(getCappedExcelDevicePixelRatio(2), 2)
    assert.equal(getCappedExcelDevicePixelRatio(3), 2)
    assert.equal(getCappedExcelDevicePixelRatio(0.75), 1)
  } finally {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: prevWindow,
    })
  }
}

const backingBytesFor = (cssW: number, cssH: number, rawDpr: number) => {
  const effectiveDpr = getCappedExcelDevicePixelRatio(rawDpr)
  return Math.ceil(cssW * effectiveDpr) * Math.ceil(cssH * effectiveDpr) * 4
}
const maxExpectedBytes = 3760 * 1920 * 4 // 28,876,800 bytes = 27.5390625 MiB
for (const dpr of [2, 3, 4]) {
  const bytes = backingBytesFor(1880, 960, dpr)
  assert.equal(bytes, maxExpectedBytes, `DPR=${dpr} should cap 1880x960 canvas at 27.54 MiB`)
  assert.ok(bytes / (1024 * 1024) <= 27.54)
}

// 2. Unmount / reload canvas zeroing resets width and height to 0.
const fakeCanvases = [
  { width: 3760, height: 1920 },
  { width: 1200, height: 800 },
]
const releasedCount = releaseExcelCanvases({
  querySelectorAll(selector: string) {
    assert.equal(selector, 'canvas')
    return fakeCanvases
  },
})
assert.equal(releasedCount, 2)
for (const canvas of fakeCanvases) {
  assert.equal(canvas.width, 0)
  assert.equal(canvas.height, 0)
}
assert.equal(releaseExcelCanvases(null), 0)

// 3. Layout & toolbar resize scheduler batches multiple resize ticks into 1 rAF per frame.
{
  const raf = createFakeRafQueue()
  let toolbarCalls = 0
  let viewportCalls = 0
  const scheduler = createExcelLayoutSyncScheduler({
    resizeToolbar: () => { toolbarCalls += 1 },
    syncViewport: () => { viewportCalls += 1 },
    requestFrame: raf.requestFrame,
    cancelFrame: raf.cancelFrame,
  })

  // Simulate rapid container + toolbar resize ticks within one animation frame.
  for (let i = 0; i < 15; i += 1) {
    scheduler.schedule({ toolbar: true })
    scheduler.schedule({ toolbar: true, viewport: true })
  }
  assert.equal(toolbarCalls, 0, 'resize callbacks must not flush synchronously')
  assert.equal(viewportCalls, 0, 'viewport sync must not flush synchronously')
  assert.equal(raf.pendingCount(), 1, 'all resize ticks in one frame share a single rAF')
  assert.equal(scheduler.hasPendingFrame(), true)

  raf.flushFrame(16)
  assert.equal(toolbarCalls, 1)
  assert.equal(viewportCalls, 1)
  assert.equal(scheduler.hasPendingFrame(), false)

  // Cancel prevents pending frame from firing after unmount.
  scheduler.schedule({ toolbar: true, viewport: true })
  assert.equal(raf.pendingCount(), 1)
  scheduler.cancel()
  assert.equal(raf.pendingCount(), 0)
  assert.equal(scheduler.hasPendingFrame(), false)
  raf.flushFrame(32)
  assert.equal(toolbarCalls, 1)
  assert.equal(viewportCalls, 1)
}

// 4. Zoom wheel coalescer reduces a 40-tick burst to at most 4 zoom commits and cancels on unmount.
{
  const raf = createFakeRafQueue()
  let zoomOutClicks = 0
  let zoomInClicks = 0
  const buttons = [
    { click: () => { zoomOutClicks += 1 } },
    { click: () => { zoomInClicks += 1 } },
  ]
  const coalescer = createExcelZoomWheelCoalescer({
    getZoomButtons: () => ({
      length: buttons.length,
      item: (index: number) => buttons[index] ?? null,
    }),
    requestFrame: raf.requestFrame,
    cancelFrame: raf.cancelFrame,
  })

  // 40-tick zoom-in burst spread across 4 animation frames (10 ticks per frame).
  let preventedCount = 0
  let stoppedCount = 0
  for (let frame = 0; frame < 4; frame += 1) {
    for (let tick = 0; tick < 10; tick += 1) {
      const handled = coalescer.handleWheel({
        ctrlKey: true,
        metaKey: false,
        deltaY: -12,
        preventDefault: () => { preventedCount += 1 },
        stopPropagation: () => { stoppedCount += 1 },
      })
      assert.equal(handled, true)
    }
    assert.equal(raf.pendingCount(), 1)
    raf.flushFrame((frame + 1) * 16)
  }
  assert.equal(preventedCount, 40)
  assert.equal(stoppedCount, 40)
  assert.equal(zoomInClicks, 4, '40-tick burst across 4 frames must produce at most 4 zoom commits')
  assert.equal(zoomOutClicks, 0)

  // Non-modifier wheel events are ignored.
  assert.equal(
    coalescer.handleWheel({
      ctrlKey: false,
      metaKey: false,
      deltaY: -100,
      preventDefault: () => { throw new Error('must not prevent default without ctrl/meta') },
      stopPropagation: () => { throw new Error('must not stop propagation without ctrl/meta') },
    }),
    false,
  )

  // Meta+wheel zoom-out pending frame is cancelled cleanly on unmount.
  coalescer.handleWheel({
    ctrlKey: false,
    metaKey: true,
    deltaY: 100,
    preventDefault: () => {},
    stopPropagation: () => {},
  })
  assert.equal(coalescer.hasPendingFrame(), true)
  coalescer.cancel()
  assert.equal(coalescer.hasPendingFrame(), false)
  assert.equal(raf.pendingCount(), 0)
  raf.flushFrame(80)
  assert.equal(zoomOutClicks, 0)
}

// 5. Structural wiring assertions across ExcelEditor, use-excel-viewport-layout, fortune-rendering, and patch.
const excelEditorSrc = fs.readFileSync(
  path.join(root, 'src/lightweight-office/editors/ExcelEditor.tsx'),
  'utf8',
)
const viewportLayoutSrc = fs.readFileSync(
  path.join(root, 'src/lightweight-office/editors/use-excel-viewport-layout.tsx'),
  'utf8',
)
const fortuneRenderingSrc = fs.readFileSync(
  path.join(root, 'src/lightweight-office/utils/fortune-rendering.ts'),
  'utf8',
)
const fortunePatchSrc = fs.readFileSync(
  path.join(root, 'patches/@fortune-sheet+react+1.0.4.patch'),
  'utf8',
)

assert.match(excelEditorSrc, /devicePixelRatio=\{devicePixelRatio\}/)
assert.match(excelEditorSrc, /releaseExcelCanvases\(shell\)/)
assert.match(
  excelEditorSrc,
  /No permanent transform\/will-change here: a persistently composited/,
  'fractional-DPR crispness comment must be preserved',
)

assert.match(viewportLayoutSrc, /createExcelLayoutSyncScheduler\(/)
assert.match(viewportLayoutSrc, /createExcelZoomWheelCoalescer\(/)
assert.match(viewportLayoutSrc, /layoutSyncScheduler\.cancel\(\)/)
assert.match(viewportLayoutSrc, /zoomWheelCoalescer\.cancel\(\)/)
assert.doesNotMatch(
  viewportLayoutSrc,
  /toolbarResizeObserver\s*=\s*new ResizeObserver\(\(\)\s*=>\s*\{\s*flushSync/,
  'toolbarResizeObserver must not call flushSync',
)
assert.doesNotMatch(
  viewportLayoutSrc,
  /handleContainerResize\s*=\s*\(\)\s*=>\s*\{[^}]*flushSync/,
  'handleContainerResize must not call flushSync',
)
assert.match(viewportLayoutSrc, /export function triggerFortuneZoom\(shell: HTMLElement, command: DocumentZoomCommand\)/)

assert.match(fortuneRenderingSrc, /const liveDpr = getCappedExcelDevicePixelRatio\(\)/)
assert.match(fortuneRenderingSrc, /snapCanvasCssSizeToBacking\(canvas, sheetCtx\?\.devicePixelRatio\)/)

assert.match(fortunePatchSrc, /Math\.min\(rawDpr \|\| 1, 2\)/)
assert.match(fortunePatchSrc, /Math\.abs\(\(contextRef\.current\.devicePixelRatio \|\| 0\) - nextDpr\) > 0\.001/)
assert.match(fortunePatchSrc, /target\.width = 0;/)
assert.match(fortunePatchSrc, /target\.height = 0;/)

// 5b. Controlled scheduleCanvasDprResync: single-frame debounce, max 2 retries per target DPR, zero window.resize dispatches.
{
  const raf = createFakeRafQueue()
  const prevWindow = globalThis.window
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  let resizeDispatches = 0
  let currentDpr = 1.5

  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      get devicePixelRatio() {
        return currentDpr
      },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent(event: Event) {
        if (event.type === 'resize') {
          resizeDispatches += 1
        }
        return true
      },
    },
  })
  globalThis.requestAnimationFrame = raf.requestFrame
  globalThis.cancelAnimationFrame = raf.cancelFrame

  try {
    const fakeShell = {
      isConnected: true,
      contains() {
        return true
      },
    } as unknown as HTMLElement
    const fakeCanvas = {
      isConnected: true,
      closest(selector: string) {
        if (selector === '.excel-editor-shell') {
          return fakeShell
        }
        return null
      },
    } as unknown as HTMLCanvasElement

    const resyncCalls: number[] = []
    const disposeShell = registerExcelRenderingShell(fakeShell, (liveDpr) => {
      resyncCalls.push(liveDpr)
    })

    // Multiple mismatch draws within the same frame coalesce to 1 rAF (attempt 1).
    scheduleCanvasDprResync(fakeCanvas, 1)
    scheduleCanvasDprResync(fakeCanvas, 1)
    assert.equal(raf.pendingCount(), 1)
    raf.flushFrame(16)
    assert.deepEqual(resyncCalls, [1.5])

    // Second mismatch frame triggers attempt 2.
    scheduleCanvasDprResync(fakeCanvas, 1)
    assert.equal(raf.pendingCount(), 1)
    raf.flushFrame(32)
    assert.deepEqual(resyncCalls, [1.5, 1.5])

    // Third mismatch frame for the same target DPR is suppressed by the retry cap (max 2).
    scheduleCanvasDprResync(fakeCanvas, 1)
    assert.equal(raf.pendingCount(), 0)
    assert.deepEqual(resyncCalls, [1.5, 1.5])

    // Once DPR converges (or switches to a new DPR target), retry budget resets.
    scheduleCanvasDprResync(fakeCanvas, 1.5)
    currentDpr = 2
    scheduleCanvasDprResync(fakeCanvas, 1.5)
    assert.equal(raf.pendingCount(), 1)
    raf.flushFrame(48)
    assert.deepEqual(resyncCalls, [1.5, 1.5, 2])
    assert.equal(resizeDispatches, 0, 'scheduleCanvasDprResync must never dispatch window.resize')

    disposeShell()
  } finally {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: prevWindow,
    })
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }
}

// 6. Latest-value frame coalescer batches drag pointermove bursts, flushes on pointerup, and cancels on pointercancel/unmount.
{
  const raf = createFakeRafQueue()
  const committed: Array<{ x: number; y: number }> = []
  const coalescer = createLatestFrameCoalescer<{ x: number; y: number }>({
    commit: (point) => { committed.push(point) },
    requestFrame: raf.requestFrame,
    cancelFrame: raf.cancelFrame,
  })

  // Rapid burst of 20 pointermove events within a single animation frame -> 1 rAF, commits only the latest point.
  for (let i = 1; i <= 20; i += 1) {
    coalescer.schedule({ x: 100 + i, y: 200 + i })
  }
  assert.equal(committed.length, 0, 'drag updates must not flush synchronously during pointermove')
  assert.equal(raf.pendingCount(), 1, 'all pointermove events in one frame share a single rAF')
  assert.equal(coalescer.hasPendingFrame(), true)

  raf.flushFrame(16)
  assert.deepEqual(committed, [{ x: 120, y: 220 }])
  assert.equal(coalescer.hasPendingFrame(), false)

  // Quick drag followed by pointerup before the next animation frame -> flush() commits latest point and cancels rAF.
  coalescer.schedule({ x: 140, y: 240 })
  coalescer.schedule({ x: 145, y: 245 })
  assert.equal(raf.pendingCount(), 1)
  assert.equal(coalescer.flush(), true)
  assert.deepEqual(committed, [{ x: 120, y: 220 }, { x: 145, y: 245 }])
  assert.equal(raf.pendingCount(), 0, 'flush() must cancel the pending rAF')
  assert.equal(coalescer.hasPendingFrame(), false)
  assert.equal(coalescer.flush(), false, 'second flush() with no pending value is a no-op')
  raf.flushFrame(32)
  assert.equal(committed.length, 2)

  // pointercancel or unmount mid-drag -> cancel() drops pending value and cancels rAF without committing.
  coalescer.schedule({ x: 180, y: 280 })
  assert.equal(raf.pendingCount(), 1)
  coalescer.cancel()
  assert.equal(raf.pendingCount(), 0)
  assert.equal(coalescer.hasPendingFrame(), false)
  raf.flushFrame(48)
  assert.equal(committed.length, 2, 'cancel() must prevent pending coordinate from committing')
}

// 7. Color picker DPR capping (148px wheel capped at 2x = 296px, 342.25 KiB vs 1,369 KiB at 4x) and structural wiring.
{
  const wheelSize = 148
  const cappedBytesAt4x = Math.round(wheelSize * getCappedExcelDevicePixelRatio(4)) ** 2 * 4
  const uncappedBytesAt4x = Math.round(wheelSize * 4) ** 2 * 4
  assert.equal(cappedBytesAt4x, 296 * 296 * 4)
  assert.equal(cappedBytesAt4x * 4, uncappedBytesAt4x, '2x DPR cap cuts 4x backing storage by 75%')

  const pickerSrc = fs.readFileSync(
    path.join(root, 'src/lightweight-office/components/ExcelCircularColorPicker.tsx'),
    'utf8',
  )
  assert.match(pickerSrc, /getCappedExcelDevicePixelRatio\(\)/)
  assert.doesNotMatch(pickerSrc, /window\.devicePixelRatio\s*\|\|\s*1/)
  assert.match(pickerSrc, /return \(\) => \{\s*canvas\.width = 0\s*canvas\.height = 0\s*\}/)
  assert.match(pickerSrc, /const rect = canvasRef\.current\?\.getBoundingClientRect\(\)/)
  assert.match(pickerSrc, /const rect = sliderRef\.current\?\.getBoundingClientRect\(\)/)
  assert.match(pickerSrc, /if \(!rect \|\| rect\.height <= 0\) return/)
  assert.match(pickerSrc, /createLatestFrameCoalescer<\{ x: number; y: number \}>/)
  assert.match(pickerSrc, /createLatestFrameCoalescer<number>/)
  assert.match(pickerSrc, /coalescer\.flush\(\)/)
  assert.match(pickerSrc, /coalescer\.cancel\(\)/)
  assert.match(pickerSrc, /window\.addEventListener\('pointercancel', onPointerCancel, true\)/)
}

// 8. Excel hidden-state formula auxiliary cache eviction under !isSaving() && isWindowHidden().
{
  let hidden = true
  let saving = true
  let formulaClearCount = 0
  let textClearCount = 0
  const mockCanvas = { width: 1200, height: 800 }
  const controller = createExcelHiddenEvictionController({
    onClearTextCaches: () => {
      textClearCount += 1
    },
    onClearFormulaCaches: () => {
      formulaClearCount += 1
    },
    isSaving: () => saving,
    isWindowHidden: () => hidden,
    releaseCanvases: () => releaseExcelCanvases({ querySelectorAll: () => [mockCanvas] }),
    onRestoreViewport: () => {},
  })

  // Active save blocks formula auxiliary cache clear even while hidden.
  controller.clear()
  assert.equal(textClearCount, 1)
  assert.equal(formulaClearCount, 0, 'in-flight save must block formula auxiliary cache clear')

  // Visible window does not clear formula auxiliary cache.
  saving = false
  hidden = false
  controller.clear()
  assert.equal(formulaClearCount, 0, 'visible window must not clear formula auxiliary cache')

  // Hidden + not saving clears formula auxiliary cache and zeroes canvas.
  hidden = true
  controller.clear()
  assert.equal(formulaClearCount, 1, 'hidden clear under !isSaving() must clear formula auxiliary cache')
  assert.equal(mockCanvas.width, 0)
  controller.dispose()

  assert.match(excelEditorSrc, /onClearFormulaCaches:/)
  assert.match(excelEditorSrc, /clearFormulaAuxiliaryCaches\?\.\(\)/)
  assert.match(fortunePatchSrc, /clearFormulaAuxiliaryCaches: function clearFormulaAuxiliaryCaches\(\)/)
}

console.log('PASS  excel viewport lifecycle: capped DPR, rAF resize/zoom/drag coalescing, and canvas release')
