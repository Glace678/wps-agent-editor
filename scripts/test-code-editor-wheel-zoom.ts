import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import {
  CODE_FONT_SIZE_DEFAULT,
  CODE_FONT_SIZE_MAX,
  clampCodeFontSize,
} from '../src/lightweight-office/utils/code-editor-constants'
import { WHEEL_ZOOM_GESTURE_IDLE_MS } from '../src/components/layout/modules/document-zoom-wheel'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const monacoDocSrc = fs.readFileSync(
  path.join(root, 'src', 'lightweight-office', 'editors', 'use-monaco-document.tsx'),
  'utf8',
)

// 1. Source guards: ensure use-monaco-document.tsx uses shared gesture helpers, rAF coalescing, and cleanup.
assert.match(
  monacoDocSrc,
  /\bcreateWheelZoomGestureState\b/,
  'use-monaco-document.tsx must use createWheelZoomGestureState',
)
assert.match(
  monacoDocSrc,
  /\baccumulateWheelZoomDelta\b/,
  'use-monaco-document.tsx must use accumulateWheelZoomDelta',
)
assert.match(
  monacoDocSrc,
  /\bWHEEL_ZOOM_GESTURE_IDLE_MS\b/,
  'use-monaco-document.tsx must use WHEEL_ZOOM_GESTURE_IDLE_MS for idle reset',
)
assert.match(
  monacoDocSrc,
  /\brequestAnimationFrame\s*\(/,
  'use-monaco-document.tsx must coalesce wheel zoom via requestAnimationFrame',
)
assert.match(
  monacoDocSrc,
  /\bcancelAnimationFrame\s*\(/,
  'use-monaco-document.tsx must cancel pending wheel zoom rAF on cleanup',
)

// Mock monaco-editor so use-monaco-document.tsx can be imported cleanly in Node.
const mockMonacoModule = {
  Uri: { file: (p: string) => ({ toString: () => `file://${p}` }) },
  KeyMod: { CtrlCmd: 1, Shift: 2, Alt: 4 },
  KeyCode: { KeyS: 1, Tab: 2, KeyW: 3, KeyN: 4, F12: 5, KeyH: 6, KeyI: 7, F2: 8, KeyR: 9, F5: 10, F10: 11, F11: 12 },
  editor: {
    defineTheme: () => {},
    getModel: () => null,
    getModels: () => [],
    createModel: () => ({ uri: { toString: () => '' }, isDisposed: () => false, dispose: () => {} }),
    setModelLanguage: () => {},
    MouseTargetType: { GUTTER_GLYPH_MARGIN: 2, GUTTER_LINE_NUMBERS: 3 },
  },
  typescript: {
    ScriptTarget: { ESNext: 99 },
    ModuleKind: { ESNext: 99 },
    ModuleResolutionKind: { NodeJs: 2 },
    JsxEmit: { ReactJSX: 4 },
    typescriptDefaults: {
      getCompilerOptions: () => ({}),
      setCompilerOptions: () => {},
      getDiagnosticsOptions: () => ({ noSemanticValidation: false, noSyntaxValidation: false }),
      setDiagnosticsOptions: () => {},
      setEagerModelSync: () => {},
    },
    javascriptDefaults: {
      getCompilerOptions: () => ({}),
      setCompilerOptions: () => {},
      getDiagnosticsOptions: () => ({ noSemanticValidation: true, noSyntaxValidation: false }),
      setDiagnosticsOptions: () => {},
      setEagerModelSync: () => {},
    },
  },
  json: { jsonDefaults: { diagnosticsOptions: {}, setDiagnosticsOptions: () => {} } },
  css: {
    cssDefaults: { options: {}, setOptions: () => {} },
    scssDefaults: { options: {}, setOptions: () => {} },
    lessDefaults: { options: {}, setOptions: () => {} },
  },
  html: {
    htmlDefaults: { options: {}, setOptions: () => {} },
    handlebarDefaults: { options: {}, setOptions: () => {} },
    razorDefaults: { options: {}, setOptions: () => {} },
  },
}

const moduleWithLoad = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown
}
const originalLoad = moduleWithLoad._load
moduleWithLoad._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request.endsWith('?worker')) {
    return { __esModule: true, default: class MockWorker { terminate() {} } }
  }
  if (request === 'monaco-editor' || request === 'monaco-editor/editor/editor.api') {
    return mockMonacoModule
  }
  if (request === 'monaco-editor/languages/features/typescript/register') {
    return mockMonacoModule.typescript
  }
  if (request === 'monaco-editor/languages/features/json/register') {
    return mockMonacoModule.json
  }
  if (request === 'monaco-editor/languages/features/css/register') {
    return mockMonacoModule.css
  }
  if (request === 'monaco-editor/languages/features/html/register') {
    return mockMonacoModule.html
  }
  if (
    request.startsWith('monaco-editor/features/')
    || request.startsWith('monaco-editor/editor/contrib/')
    || request.startsWith('monaco-editor/editor/common/services/')
  ) {
    return {}
  }
  if (request.startsWith('monaco-editor/languages/definitions/')) {
    return { conf: {}, language: { tokenizer: {} } }
  }
  return originalLoad.call(this, request, parent, isMain)
}

type MonacoWheelExports = {
  installMonacoWheelZoom: (
    host: Pick<HTMLElement, 'addEventListener' | 'removeEventListener'>,
    changeFontSize: (delta: number) => void,
  ) => { dispose: () => void }
}

const MONACO_DOC_PATH = '../src/lightweight-office/editors/use-monaco-document'

async function main(): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  })

  let nextRafId = 1
  const pendingRafs = new Map<number, FrameRequestCallback>()
  let canceledRafCount = 0

  let nextTimerId = 1
  let nowMs = 0
  const pendingTimers = new Map<number, { dueAt: number; fn: () => void }>()
  let clearedTimerCount = 0

  const flushRafs = () => {
    const entries = [...pendingRafs.entries()]
    pendingRafs.clear()
    for (const [, cb] of entries) {
      cb(nowMs)
    }
  }

  const advanceTime = (ms: number) => {
    nowMs += ms
    for (const [id, timer] of [...pendingTimers.entries()]) {
      if (timer.dueAt <= nowMs) {
        pendingTimers.delete(id)
        timer.fn()
      }
    }
  }

  const env: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    WheelEvent: dom.window.WheelEvent,
    requestAnimationFrame: (cb: FrameRequestCallback) => {
      const id = nextRafId++
      pendingRafs.set(id, cb)
      return id
    },
    cancelAnimationFrame: (id: number) => {
      if (pendingRafs.delete(id)) canceledRafCount += 1
    },
    setTimeout: (fn: () => void, delay = 0) => {
      const id = nextTimerId++
      pendingTimers.set(id, { dueAt: nowMs + delay, fn })
      return id
    },
    clearTimeout: (id: number) => {
      if (pendingTimers.delete(id)) clearedTimerCount += 1
    },
  }

  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  try {
    const { installMonacoWheelZoom } = (await import(MONACO_DOC_PATH)) as MonacoWheelExports
    const host = dom.window.document.getElementById('host') as HTMLDivElement

    const deltas: number[] = []
    let fontSize = CODE_FONT_SIZE_DEFAULT
    let hintCount = 0
    const changeFontSize = (delta: number) => {
      deltas.push(delta)
      const next = clampCodeFontSize(fontSize + delta)
      if (next !== fontSize) hintCount += 1
      fontSize = next
    }

    const wheelZoom = installMonacoWheelZoom(host, changeFontSize)

    const dispatchWheel = (init: WheelEventInit) => {
      const ev = new dom.window.WheelEvent('wheel', {
        bubbles: true,
        cancelable: true,
        deltaMode: 0,
        ...init,
      })
      host.dispatchEvent(ev)
      return ev
    }

    // 2. Unmodified vertical scroll is never intercepted.
    const plainWheel = dispatchWheel({ deltaY: -100, ctrlKey: false, metaKey: false })
    assert.equal(plainWheel.defaultPrevented, false, 'plain wheel must not call preventDefault')
    assert.equal(pendingRafs.size, 0, 'plain wheel must not schedule rAF')
    assert.equal(deltas.length, 0, 'plain wheel must not change fontSize')

    // 3. Single-frame 40-tick Ctrl+wheel burst coalesces into 1 rAF commit and 1 hint update.
    for (let i = 0; i < 40; i += 1) {
      const ev = dispatchWheel({ deltaY: -100, ctrlKey: true })
      assert.equal(ev.defaultPrevented, true, 'Ctrl+wheel must call preventDefault')
    }
    assert.equal(deltas.length, 0, 'wheel burst must not commit synchronously before rAF')
    assert.equal(pendingRafs.size, 1, '40-tick burst in one frame must schedule exactly 1 rAF')
    flushRafs()
    assert.deepEqual(deltas, [40], 'flushed frame must commit summed delta (+40) in one call')
    assert.equal(fontSize, CODE_FONT_SIZE_MAX, 'multi-step delta must clamp at CODE_FONT_SIZE_MAX')
    assert.equal(hintCount, 1, 'single flushed frame must trigger showHint once')

    // 4. Mid-frame direction reversal drops prior pendingSteps so reverse responds immediately.
    deltas.length = 0
    dispatchWheel({ deltaY: -100, ctrlKey: true })
    dispatchWheel({ deltaY: -100, ctrlKey: true })
    dispatchWheel({ deltaY: -100, ctrlKey: true })
    dispatchWheel({ deltaY: 100, ctrlKey: true })
    assert.equal(pendingRafs.size, 1, 'mid-frame reversal reuses the scheduled rAF')
    flushRafs()
    assert.deepEqual(deltas, [-1], 'mid-frame direction reversal must drop prior pendingSteps and emit -1')

    // 4b. Zoom-in step followed by fractional reverse drops pendingSteps without stale commit.
    deltas.length = 0
    dispatchWheel({ deltaY: -100, ctrlKey: true })
    dispatchWheel({ deltaY: 20, ctrlKey: true }) // +0.2 reverse remainder
    flushRafs()
    assert.deepEqual(deltas, [], 'fractional reverse mid-frame must cancel stale pendingSteps')

    // Clear the +0.2 remainder via idle timeout before next check.
    advanceTime(WHEEL_ZOOM_GESTURE_IDLE_MS)

    // 5. 160 ms idle timeout resets stale fractional remainder so a new gesture starts fresh.
    deltas.length = 0
    for (let i = 0; i < 7; i += 1) {
      dispatchWheel({ deltaY: -10, ctrlKey: true }) // -0.7 total
    }
    assert.equal(pendingRafs.size, 0, 'sub-step fractional deltas must not schedule rAF')
    advanceTime(WHEEL_ZOOM_GESTURE_IDLE_MS)
    for (let i = 0; i < 4; i += 1) {
      dispatchWheel({ deltaY: -10, ctrlKey: true }) // -0.4 total; would be -1.1 if remainder was not reset
    }
    assert.equal(pendingRafs.size, 0, 'idle reset after 160 ms must clear stale fractional remainder')
    assert.deepEqual(deltas, [], 'idle reset must prevent stale remainder from triggering a step')

    // 6. Unmount / dispose cancels pending rAF and idle timer and removes the wheel listener.
    deltas.length = 0
    dispatchWheel({ deltaY: -100, metaKey: true })
    assert.equal(pendingRafs.size, 1, 'Meta+wheel should schedule rAF')
    assert.equal(pendingTimers.size, 1, 'Meta+wheel should schedule idle timer')

    const canceledBefore = canceledRafCount
    const clearedBefore = clearedTimerCount
    wheelZoom.dispose()
    assert.equal(canceledRafCount, canceledBefore + 1, 'dispose must cancel pending rAF')
    assert.equal(clearedTimerCount, clearedBefore + 1, 'dispose must clear pending idle timer')
    assert.equal(pendingRafs.size, 0, 'no pending rAF after dispose')
    assert.equal(pendingTimers.size, 0, 'no pending idle timer after dispose')

    flushRafs()
    advanceTime(WHEEL_ZOOM_GESTURE_IDLE_MS * 2)
    assert.deepEqual(deltas, [], 'no changeFontSize commit may run after dispose')

    const afterDispose = dispatchWheel({ deltaY: -100, ctrlKey: true })
    assert.equal(afterDispose.defaultPrevented, false, 'dispose must remove capture wheel listener')
    assert.deepEqual(deltas, [], 'wheel events after dispose must be ignored')

    console.log('code editor wheel zoom coalescing and idle reset: ok')
  } finally {
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
