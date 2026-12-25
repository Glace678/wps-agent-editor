// Pure-Node regression verifier for BottomPanel output windowing and deferred
// panel height persistence.
// Run: node scripts/verify-bottom-panel-output-and-height.mjs
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Install an in-memory localStorage spy before importing the Zustand store.
const storageMap = new Map()
const setItemCalls = []

globalThis.localStorage = {
  getItem(key) {
    return storageMap.has(key) ? storageMap.get(key) : null
  },
  setItem(key, value) {
    setItemCalls.push({ key: String(key), value: String(value) })
    storageMap.set(String(key), String(value))
  },
  removeItem(key) {
    storageMap.delete(String(key))
  },
  clear() {
    storageMap.clear()
  },
}

async function loadModules() {
  const stubUiPlugin = {
    name: 'stub-ui-imports',
    setup(pluginBuild) {
      pluginBuild.onResolve(
        {
          filter:
            /^(lucide-react|@\/components\/ui\/|@\/lib\/i18n\/runtime|@\/stores\/debug\.store|\.\/panel\/)/,
        },
        (args) => ({ path: args.path, namespace: 'ui-stub' }),
      )
      pluginBuild.onLoad({ filter: /.*/, namespace: 'ui-stub' }, () => ({
        contents: [
          'const noop = () => null',
          'export default noop',
          'export const Bug = noop, ChevronDown = noop, CircleAlert = noop, Copy = noop',
          'export const SquareTerminal = noop, Terminal = noop, Trash2 = noop, X = noop',
          'export const Button = noop, Tooltip = noop, TooltipContent = noop, TooltipTrigger = noop',
          'export const useTranslation = () => ({ t: (k) => k })',
          'export const useDebugStore = () => null',
          'export const ProblemsView = noop, DebugConsoleView = noop, TerminalView = noop, ReferencesView = noop',
        ].join('\n'),
        loader: 'js',
      }))
    },
  }

  const result = await build({
    stdin: {
      contents: [
        "export * from './src/stores/panel.store.ts'",
        "export {",
        "  OUTPUT_WINDOW_LINE_THRESHOLD,",
        "  OUTPUT_WINDOW_CHAR_THRESHOLD,",
        "  OUTPUT_ROW_HEIGHT_PX,",
        "  OUTPUT_OVERSCAN_LINES,",
        "  shouldWindowOutput,",
        "  computeOutputWindow,",
        "  computeClampedPanelHeight,",
        "  createPanelResizeDragController,",
        "} from './src/components/layout/BottomPanel.tsx'",
      ].join('\n'),
      resolveDir: root,
      sourcefile: 'verify-bottom-panel-entry.ts',
      loader: 'ts',
    },
    tsconfig: path.join(root, 'tsconfig.web.json'),
    platform: 'node',
    format: 'esm',
    bundle: true,
    write: false,
    plugins: [stubUiPlugin],
  })
  const bytes = result.outputFiles[0].contents
  return import('data:text/javascript;base64,' + Buffer.from(bytes).toString('base64'))
}

const mod = await loadModules()
const {
  usePanelStore,
  BOTTOM_PANEL_HEIGHT_KEY,
  OUTPUT_WINDOW_LINE_THRESHOLD,
  OUTPUT_WINDOW_CHAR_THRESHOLD,
  OUTPUT_ROW_HEIGHT_PX,
  OUTPUT_OVERSCAN_LINES,
  shouldWindowOutput,
  computeOutputWindow,
  computeClampedPanelHeight,
  createPanelResizeDragController,
} = mod

function resetSpy() {
  setItemCalls.length = 0
}

// ---------------------------------------------------------------------------
// 1. 120 drag moves coalesce to <=1 store update/frame and 1 localStorage write
// ---------------------------------------------------------------------------
{
  resetSpy()
  usePanelStore.setState({ height: 200 })

  let storeUpdates = 0
  const unsub = usePanelStore.subscribe(() => {
    storeUpdates += 1
  })

  const viewportHeight = 900
  let nextFrameId = 1
  const pendingFrames = new Map()
  const cancelledFrames = []
  let dragEndHandler = null
  let detachedCount = 0

  const controller = createPanelResizeDragController({
    getViewportHeight: () => viewportHeight,
    setHeight: (h, opts) => usePanelStore.getState().setHeight(h, opts),
    persistHeight: () => usePanelStore.getState().persistHeight(),
    requestFrame: (cb) => {
      const id = nextFrameId++
      pendingFrames.set(id, cb)
      return id
    },
    cancelFrame: (id) => {
      cancelledFrames.push(id)
      pendingFrames.delete(id)
    },
    addDragEndListeners: (onEnd) => {
      dragEndHandler = onEnd
      return () => {
        dragEndHandler = null
        detachedCount += 1
      }
    },
  })

  controller.begin()

  // Simulate 120 raw mousemove events spread across 6 frames (20 moves/frame).
  const totalMoves = 120
  const frames = 6
  const movesPerFrame = totalMoves / frames
  let lastClientY = 700
  for (let frame = 0; frame < frames; frame += 1) {
    for (let i = 0; i < movesPerFrame; i += 1) {
      lastClientY -= 2
      controller.onMove(lastClientY)
    }
    assert.equal(pendingFrames.size, 1, 'at most 1 rAF scheduled per frame')
    for (const [id, cb] of [...pendingFrames.entries()]) {
      pendingFrames.delete(id)
      cb()
    }
  }

  assert.ok(
    storeUpdates <= frames,
    `expected at most ${frames} store updates for 120 moves, got ${storeUpdates}`,
  )
  assert.equal(
    setItemCalls.length,
    0,
    `expected 0 localStorage.setItem writes during 120 drag moves, got ${setItemCalls.length}`,
  )

  // End drag via mouseup.
  assert.equal(typeof dragEndHandler, 'function', 'drag end listener should be attached')
  dragEndHandler()

  const expectedFinalHeight = computeClampedPanelHeight(lastClientY, viewportHeight)
  assert.equal(usePanelStore.getState().height, expectedFinalHeight)
  assert.equal(
    setItemCalls.length,
    1,
    `expected exactly 1 localStorage.setItem write on drag end, got ${setItemCalls.length}`,
  )
  assert.deepEqual(setItemCalls[0], {
    key: BOTTOM_PANEL_HEIGHT_KEY,
    value: String(expectedFinalHeight),
  })
  assert.equal(detachedCount, 1, 'drag end listeners should be detached once')
  unsub()
  console.log('PASS: 120 drag moves coalesce to 1 update/frame and 1 localStorage write on drag end')
}

// ---------------------------------------------------------------------------
// 2. Drag ending via blur cancels pending rAF, applies final height, writes once
// ---------------------------------------------------------------------------
{
  resetSpy()
  usePanelStore.setState({ height: 200 })

  const viewportHeight = 900
  let nextFrameId = 1
  const pendingFrames = new Map()
  const cancelledFrames = []
  let blurHandler = null

  const controller = createPanelResizeDragController({
    getViewportHeight: () => viewportHeight,
    setHeight: (h, opts) => usePanelStore.getState().setHeight(h, opts),
    persistHeight: () => usePanelStore.getState().persistHeight(),
    requestFrame: (cb) => {
      const id = nextFrameId++
      pendingFrames.set(id, cb)
      return id
    },
    cancelFrame: (id) => {
      cancelledFrames.push(id)
      pendingFrames.delete(id)
    },
    addDragEndListeners: (onEnd) => {
      blurHandler = onEnd
      return () => {
        blurHandler = null
      }
    },
  })

  controller.begin()
  controller.onMove(550) // height = 350, still pending in rAF
  assert.equal(pendingFrames.size, 1)
  assert.equal(setItemCalls.length, 0)

  // Window blurs before rAF fires.
  blurHandler()

  assert.equal(cancelledFrames.length, 1, 'pending rAF should be cancelled on blur')
  assert.equal(pendingFrames.size, 0)
  assert.equal(usePanelStore.getState().height, 350)
  assert.equal(setItemCalls.length, 1)
  assert.equal(setItemCalls[0].value, '350')
  assert.equal(blurHandler, null, 'listeners detached after blur')
  console.log('PASS: blur ends drag, cancels pending rAF, applies final height, and writes once')
}

// ---------------------------------------------------------------------------
// 3. No-op setHeight skips store update; default setHeight persists; rAF fallback
// ---------------------------------------------------------------------------
{
  resetSpy()
  usePanelStore.setState({ height: 260 })
  let notifications = 0
  const unsub = usePanelStore.subscribe(() => {
    notifications += 1
  })

  usePanelStore.getState().setHeight(260, { persist: false })
  assert.equal(notifications, 0, 'clamped === current height should skip store update')
  assert.equal(setItemCalls.length, 0)

  usePanelStore.getState().setHeight(300)
  assert.equal(notifications, 1)
  assert.equal(setItemCalls.length, 1)
  assert.equal(setItemCalls[0].value, '300')

  // Fallback when requestAnimationFrame is unavailable.
  resetSpy()
  let endHandler = null
  const fallbackController = createPanelResizeDragController({
    getViewportHeight: () => 900,
    setHeight: (h, opts) => usePanelStore.getState().setHeight(h, opts),
    persistHeight: () => usePanelStore.getState().persistHeight(),
    requestFrame: undefined,
    cancelFrame: undefined,
    addDragEndListeners: (onEnd) => {
      endHandler = onEnd
      return () => {
        endHandler = null
      }
    },
  })

  fallbackController.begin()
  for (let i = 0; i < 120; i += 1) {
    fallbackController.onMove(650 - i)
  }
  assert.equal(setItemCalls.length, 0, 'fallback drag moves should not persist until drag end')
  endHandler()
  assert.equal(setItemCalls.length, 1, 'fallback drag end should persist once')

  // Dispose on unmount cancels pending rAF and detaches listeners without persisting.
  resetSpy()
  const pendingFrames = new Map()
  let cancelCount = 0
  let listenerAttached = false
  const unmountController = createPanelResizeDragController({
    getViewportHeight: () => 900,
    setHeight: (h, opts) => usePanelStore.getState().setHeight(h, opts),
    persistHeight: () => usePanelStore.getState().persistHeight(),
    requestFrame: (cb) => {
      pendingFrames.set(1, cb)
      return 1
    },
    cancelFrame: () => {
      cancelCount += 1
      pendingFrames.clear()
    },
    addDragEndListeners: () => {
      listenerAttached = true
      return () => {
        listenerAttached = false
      }
    },
  })
  unmountController.begin()
  unmountController.onMove(500)
  unmountController.dispose()
  assert.equal(cancelCount, 1, 'dispose should cancel pending rAF')
  assert.equal(listenerAttached, false, 'dispose should detach drag-end listeners')
  assert.equal(setItemCalls.length, 0, 'dispose should not write localStorage')

  unsub()
  console.log('PASS: no-op setHeight skip, default persist, rAF fallback, and unmount cleanup')
}

// ---------------------------------------------------------------------------
// 4. 65,536-line 4 MiB output payload windowing & full-text copy preservation
// ---------------------------------------------------------------------------
{
  const lineCount = 65_536
  const rawLines = Array.from({ length: lineCount }, (_, idx) => {
    const prefix = `line-${String(idx).padStart(5, '0')}: `
    return prefix + 'x'.repeat(63 - prefix.length)
  })
  const payload4MiB = rawLines.join('\n')
  assert.ok(
    Buffer.byteLength(payload4MiB, 'utf8') >= 4 * 1024 * 1024 - 1,
    'payload should be ~4 MiB',
  )

  const check = shouldWindowOutput(payload4MiB)
  assert.equal(check.windowed, true, '4 MiB payload must activate windowing')
  assert.equal(check.lines.length, lineCount)

  const viewportHeight = 240
  const totalHeight = lineCount * OUTPUT_ROW_HEIGHT_PX
  for (const scrollTop of [0, 500_000, totalHeight + 50_000]) {
    const win = computeOutputWindow(check.lines.length, scrollTop, viewportHeight)
    const renderedCount = win.endIndex - win.startIndex
    assert.ok(
      renderedCount > 0 && renderedCount < 150,
      `expected bounded visible slice (< 150 lines) at scrollTop=${scrollTop}, got ${renderedCount}`,
    )
    assert.equal(
      win.topSpacerHeight + renderedCount * OUTPUT_ROW_HEIGHT_PX + win.bottomSpacerHeight,
      totalHeight,
      'spacers + visible rows must equal total virtual height',
    )
    const slice = check.lines.slice(win.startIndex, win.endIndex)
    assert.equal(slice[0], rawLines[win.startIndex])
    assert.equal(slice[slice.length - 1], rawLines[win.endIndex - 1])
  }

  // Store keeps the complete 4 MiB string so handleCopyOutput copies everything.
  usePanelStore.getState().showRunResult({
    text: payload4MiB,
    command: 'node large-output.js',
    exitCode: 0,
    success: true,
  })
  assert.equal(
    usePanelStore.getState().outputText,
    payload4MiB,
    'usePanelStore must preserve full 4 MiB outputText for copy',
  )
  assert.equal(usePanelStore.getState().outputText.length, payload4MiB.length)

  // Threshold checks.
  const small400 = Array.from({ length: OUTPUT_WINDOW_LINE_THRESHOLD }, (_, i) => `l${i}`).join('\n')
  assert.equal(shouldWindowOutput(small400).windowed, false, '400 short lines stay unwindowed')

  const overLines = Array.from({ length: OUTPUT_WINDOW_LINE_THRESHOLD + 1 }, (_, i) => `l${i}`).join('\n')
  assert.equal(shouldWindowOutput(overLines).windowed, true, '401 lines activate windowing')

  const overChars = 'a'.repeat(OUTPUT_WINDOW_CHAR_THRESHOLD + 1)
  assert.equal(shouldWindowOutput(overChars).windowed, true, '>65,536 chars activate windowing')

  // Clearing / shrinking while scrolled down clamps safely with no empty space.
  const clearedWindow = computeOutputWindow(0, 500_000, viewportHeight)
  assert.equal(clearedWindow.clampedScrollTop, 0)
  assert.equal(clearedWindow.startIndex, 0)
  assert.equal(clearedWindow.endIndex, 0)

  const shrunkWindow = computeOutputWindow(10, 500_000, viewportHeight)
  assert.equal(shrunkWindow.clampedScrollTop, 0)
  assert.equal(shrunkWindow.startIndex, 0)
  assert.equal(shrunkWindow.endIndex, 10)

  assert.equal(OUTPUT_ROW_HEIGHT_PX, 20)
  assert.equal(OUTPUT_OVERSCAN_LINES, 40)

  console.log('PASS: 65,536-line 4 MiB output windows to <150 rendered lines and preserves full copy state')
}

console.log('\nAll bottom panel output windowing and height persistence checks passed.')
