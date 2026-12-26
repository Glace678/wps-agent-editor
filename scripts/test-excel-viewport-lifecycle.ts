import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MAX_EXCEL_DEVICE_PIXEL_RATIO,
  createExcelLayoutSyncScheduler,
  createExcelZoomWheelCoalescer,
  getCappedExcelDevicePixelRatio,
  releaseExcelCanvases,
} from '../src/lightweight-office/utils/excel-viewport-lifecycle'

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
assert.equal(getCappedExcelDevicePixelRatio(0), 1)
assert.equal(getCappedExcelDevicePixelRatio(Number.NaN), 1)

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
assert.match(fortunePatchSrc, /target\.width = 0;/)
assert.match(fortunePatchSrc, /target\.height = 0;/)

console.log('PASS  excel viewport lifecycle: capped DPR, rAF resize/zoom coalescing, and canvas release')
