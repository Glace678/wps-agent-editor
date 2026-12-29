/**
 * Regression suite for native window event forwarding and lifecycle handling:
 * 1. ScaleFactorChanged payload validation, subscriber notification, and resize dispatch
 * 2. Occluded payload validation, hidden-state tracking, and cache eviction lifecycle
 * 3. Source guards confirming Rust lib.rs/app.rs and frontend shell/editor wiring
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  getLastWindowScaleFactor,
  handleWindowOccludedEvent,
  handleWindowScaleFactorEvent,
  isWindowEffectivelyHidden,
  isWindowOccluded,
  resetWindowEventStateForTest,
  subscribeWindowOccluded,
  subscribeWindowScaleFactor,
  WINDOW_OCCLUDED_EVENT,
  WINDOW_SCALE_FACTOR_CHANGED_EVENT,
} from '../src/lib/window-events'
import {
  installCacheVisibilityLifecycle,
  registerCacheEvictionParticipant,
} from '../src/lib/cache-lifecycle'
import { DESKTOP_COMMANDS } from '../src/platform/commands'
import { configureTauriBindings } from '../src/platform/transport'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const readSource = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8')

async function main() {
  resetWindowEventStateForTest()

  // 1. ScaleFactorChanged validation, subscriber notification, and window resize dispatch.
  const observedScales: number[] = []
  let resizeDispatched = 0
  const prevWindow = globalThis.window
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      dispatchEvent(event: Event) {
        if (event.type === 'resize') resizeDispatched += 1
        return true
      },
    },
  })

  try {
    const unsubScale = subscribeWindowScaleFactor((scale) => {
      observedScales.push(scale)
    })

    assert.equal(handleWindowScaleFactorEvent(null), false)
    assert.equal(handleWindowScaleFactorEvent({ scaleFactor: 0 }), false)
    assert.equal(handleWindowScaleFactorEvent({ scaleFactor: -1 }), false)
    assert.equal(handleWindowScaleFactorEvent({ scaleFactor: Number.NaN }), false)
    assert.equal(observedScales.length, 0)
    assert.equal(resizeDispatched, 0)

    assert.equal(handleWindowScaleFactorEvent({ scaleFactor: 2 }), true)
    assert.deepEqual(observedScales, [2])
    assert.equal(getLastWindowScaleFactor(), 2)
    assert.equal(resizeDispatched, 1)

    unsubScale()
    assert.equal(handleWindowScaleFactorEvent({ scaleFactor: 1.25 }), true)
    assert.deepEqual(observedScales, [2])
    assert.equal(getLastWindowScaleFactor(), 1.25)
    assert.equal(resizeDispatched, 2)
  } finally {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: prevWindow,
    })
  }

  // 2. Occluded event drives isWindowOccluded / isWindowEffectivelyHidden and cache eviction.
  resetWindowEventStateForTest()
  const observedOccluded: boolean[] = []
  const unsubOccluded = subscribeWindowOccluded((occluded) => {
    observedOccluded.push(occluded)
  })

  let clearedCount = 0
  const unregCache = registerCacheEvictionParticipant({
    id: 'test-window-occluded-cache',
    evictIdle: () => 0,
    clear: () => {
      clearedCount += 1
    },
  })
  const stopLifecycle = installCacheVisibilityLifecycle({
    sweepIntervalMs: 60_000,
    hiddenEvictDelayMs: 25,
  })
  let backendEvictCalls = 0
  configureTauriBindings({
    invoke: async <T>(command: string) => {
      if (command === DESKTOP_COMMANDS.documents.evictIdleCaches) {
        backendEvictCalls += 1
        return { success: true } as T
      }
      throw new Error(`Unexpected command: ${command}`)
    },
  })

  try {
    assert.equal(isWindowOccluded(), false)
    assert.equal(isWindowEffectivelyHidden(), false)
    assert.equal(handleWindowOccludedEvent({ occluded: 'yes' }), false)

    // Occlude and quickly un-occlude before delay -> eviction cancelled.
    assert.equal(handleWindowOccludedEvent({ occluded: true }), true)
    assert.equal(isWindowOccluded(), true)
    assert.equal(isWindowEffectivelyHidden(), true)
    assert.deepEqual(observedOccluded, [true])

    assert.equal(handleWindowOccludedEvent({ occluded: false }), true)
    assert.equal(isWindowOccluded(), false)
    assert.equal(isWindowEffectivelyHidden(), false)
    assert.deepEqual(observedOccluded, [true, false])

    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(clearedCount, 0)
    assert.equal(backendEvictCalls, 0)

    // Stay occluded past hiddenEvictDelayMs -> registered caches and default backend evictor run.
    assert.equal(handleWindowOccludedEvent({ occluded: true }), true)
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(clearedCount, 1)
    assert.equal(backendEvictCalls, 1, 'default backend idle evictor must be registered on module load without TDZ')

    assert.equal(handleWindowOccludedEvent({ occluded: false }), true)
  } finally {
    configureTauriBindings(undefined)
    stopLifecycle()
    unregCache()
    unsubOccluded()
    resetWindowEventStateForTest()
  }

  // 3. Source contract guards across Rust and TypeScript.
  const rustLib = readSource('src-tauri/src/lib.rs')
  const rustApp = readSource('src-tauri/src/commands/app.rs')
  const appTsx = readSource('src/App.tsx')
  const pdfViewer = readSource('src/lightweight-office/editors/PdfViewer.tsx')
  const excelEditor = readSource('src/lightweight-office/editors/ExcelEditor.tsx')
  const windowEventsSrc = readSource('src/lib/window-events.ts')
  const fortuneRendering = readSource('src/lightweight-office/utils/fortune-rendering.ts')

  assert.ok(rustLib.includes('tauri::WindowEvent::ScaleFactorChanged'))
  assert.ok(rustLib.includes('WINDOW_OCCLUDED_EVENT'))
  assert.ok(rustLib.includes('graphics_safe_mode::bootstrap_before_tauri()'))
  assert.ok(rustApp.includes(`"${WINDOW_SCALE_FACTOR_CHANGED_EVENT}"`))
  assert.ok(rustApp.includes(`"${WINDOW_OCCLUDED_EVENT}"`))
  assert.ok(appTsx.includes('installNativeWindowEvents'))
  assert.ok(pdfViewer.includes('subscribeWindowScaleFactor'))
  assert.ok(excelEditor.includes('subscribeWindowScaleFactor'))
  assert.match(windowEventsSrc, /from\s+['"]@\/platform\/transport['"]/)
  assert.doesNotMatch(windowEventsSrc, /from\s+['"]@\/platform['"]/)
  assert.match(
    excelEditor,
    /subscribeWindowScaleFactor\(\(scaleFactor\)\s*=>\s*\{\s*updateDprAndRedraw\(scaleFactor\)\s*\}\)/,
    'ExcelEditor must forward native scaleFactor payload into updateDprAndRedraw',
  )
  assert.doesNotMatch(
    fortuneRendering,
    /window\.dispatchEvent\(new Event\('resize'\)\)/,
    'fortune-rendering.ts must not blindly dispatch global window resize events',
  )
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
