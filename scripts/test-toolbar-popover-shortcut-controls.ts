import assert from 'node:assert/strict'
import {
  computePopoverPosition,
  isTriggerVisibleInViewport,
} from '../src/hooks/use-popover'

async function main() {
  const documentShortcutsPath = '../src/lightweight-office/document-shortcuts'
  const { clampAndSnapShortcutPosition } = (await import(documentShortcutsPath)) as {
    clampAndSnapShortcutPosition: (
      x: number,
      y: number,
      containerWidth: number,
      containerHeight: number,
      buttonWidth: number,
      buttonHeight: number,
    ) => { x: number; y: number }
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

  console.log('toolbar, popover, and shortcut controls unit tests: ok')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
