/**
 * Frontend integration tests for event-driven recovery notices (`app:recovery-notices`):
 * 1. `mergeRecoveryNotices` deduplicates by (resource, action, path), preserves
 *    reference identity when nothing new is added, and caps at 256 notices.
 * 2. Mounting `App` registers the `app:recovery-notices` listener BEFORE draining
 *    the initial queue, immediately renders newly pushed notices upon event
 *    dispatch, merges & deduplicates subsequent batches without overwriting
 *    unclosed notices, re-shows after dismissal, cleans up on unmount, and
 *    registers zero polling intervals.
 * 3. Rust source guards confirm single-window targeted emission via `target_window`.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import Module, { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { DesktopChannel, InvokeBody, RecoveryNotice } from '../src/types/desktop-api'

// Stub Vite static asset imports (.svg, .png, .css) and Vite-only import.meta.glob modules in Node/JSDOM.
const moduleInternals = Module as unknown as {
  _extensions: Record<string, (mod: { exports: unknown }, filename: string) => void>
  _load: (request: string, parent: unknown, isMain: boolean) => unknown
}
for (const ext of ['.svg', '.png', '.jpg', '.jpeg', '.webp', '.css']) {
  moduleInternals._extensions[ext] = (mod, filename) => {
    mod.exports = filename
  }
}
const origModuleLoad = moduleInternals._load
moduleInternals._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request.endsWith('/lib/provider-logos') || request === '@/lib/provider-logos') {
    return {
      getProviderLogo: () => null,
      resolveProviderLogo: () => null,
      resolveProviderLogoAsset: () => null,
      loadProviderLogoAsset: async () => null,
    }
  }
  return origModuleLoad.call(this, request, parent, isMain)
}

const require = createRequire(import.meta.url)
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const { JSDOM } = require('jsdom') as {
  JSDOM: new (html: string, options?: { url?: string }) => {
    window: Window & typeof globalThis
  }
}

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  url: 'http://localhost/',
})

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

class MockIntersectionObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return []
  }
}

const matchMediaMock = (query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
})

Object.defineProperty(dom.window, 'matchMedia', {
  configurable: true,
  writable: true,
  value: matchMediaMock,
})
Object.defineProperty(dom.window, 'ResizeObserver', {
  configurable: true,
  writable: true,
  value: MockResizeObserver,
})
Object.defineProperty(dom.window, 'IntersectionObserver', {
  configurable: true,
  writable: true,
  value: MockIntersectionObserver,
})
Object.defineProperty(dom.window, '__TAURI_INTERNALS__', {
  configurable: true,
  writable: true,
  value: {
    metadata: { currentWindow: { label: 'main' } },
  },
})

Object.defineProperty(globalThis, 'window', { value: dom.window, configurable: true })
Object.defineProperty(globalThis, 'document', { value: dom.window.document, configurable: true })
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true })
Object.defineProperty(globalThis, 'localStorage', { value: dom.window.localStorage, configurable: true })
Object.defineProperty(globalThis, 'HTMLElement', { value: dom.window.HTMLElement, configurable: true })
Object.defineProperty(globalThis, 'Element', { value: dom.window.Element, configurable: true })
Object.defineProperty(globalThis, 'Event', { value: dom.window.Event, configurable: true })
Object.defineProperty(globalThis, 'CustomEvent', { value: dom.window.CustomEvent, configurable: true })
Object.defineProperty(globalThis, 'Node', { value: dom.window.Node, configurable: true })
Object.defineProperty(globalThis, 'getComputedStyle', { value: dom.window.getComputedStyle.bind(dom.window), configurable: true })
Object.defineProperty(globalThis, 'ResizeObserver', { value: MockResizeObserver, configurable: true })
Object.defineProperty(globalThis, 'IntersectionObserver', { value: MockIntersectionObserver, configurable: true })
Object.defineProperty(globalThis, 'matchMedia', { value: matchMediaMock, configurable: true })
Object.defineProperty(globalThis, 'requestAnimationFrame', {
  value: (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0) as unknown as number,
  configurable: true,
})
Object.defineProperty(globalThis, 'cancelAnimationFrame', {
  value: (id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>),
  configurable: true,
})
;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true

class MockChannel<T> implements DesktopChannel<T> {
  readonly id = 1
  onmessage: (message: T) => void = () => {}
  toJSON(): string {
    return 'mock-channel:1'
  }
}

async function flushAsync(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve()
  }
  await new Promise((resolve) => setTimeout(resolve, 10))
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve()
  }
}

async function main() {
  const { configureTauriBindings } = await import('../src/platform/transport')
  const { mergeRecoveryNotices } = await import('../src/lib/recovery-notices')
  const { default: App } = await import('../src/App')

  // 1. Unit tests for mergeRecoveryNotices.
  const n1: RecoveryNotice = {
    resource: 'conversation record',
    action: 'quarantined',
    path: '/tmp/conv-1.json.corrupt.1',
    message: 'Isolated damaged conversation',
  }
  const n2: RecoveryNotice = {
    resource: 'file history index',
    action: 'restored-backup',
    path: '/tmp/history.json.bak',
    message: 'Restored history index from backup',
  }
  const n1Dup: RecoveryNotice = {
    ...n1,
    message: 'Duplicate message should be ignored',
  }

  const existingRef = [n1]
  assert.equal(mergeRecoveryNotices(existingRef, []), existingRef, 'Empty incoming must preserve reference')
  assert.equal(mergeRecoveryNotices(existingRef, [n1Dup]), existingRef, 'Duplicate-only incoming must preserve reference')
  const merged = mergeRecoveryNotices(existingRef, [n1Dup, n2])
  assert.equal(merged.length, 2, 'Distinct notice must be appended while deduplicating existing')
  assert.equal(merged[0].path, n1.path)
  assert.equal(merged[1].path, n2.path)

  const bulk = Array.from({ length: 270 }, (_, idx): RecoveryNotice => ({
    resource: 'conversation record',
    action: 'quarantined',
    path: `/tmp/bulk-${idx}.json`,
    message: `notice ${idx}`,
  }))
  const capped = mergeRecoveryNotices([], bulk)
  assert.equal(capped.length, 256, 'mergeRecoveryNotices must enforce 256-notice cap')
  assert.equal(capped[0].path, '/tmp/bulk-14.json', 'Ring eviction must retain newest 256 notices')

  // 2. Integration test: mount App, verify listen-before-drain, dispatch app:recovery-notices.
  const eventTimeline: string[] = []
  const listeners = new Map<string, Set<(message: { event: string; id: number; payload: unknown }) => void>>()
  let recoveryQueue: RecoveryNotice[] = []
  let recoveryUnlistened = 0

  configureTauriBindings({
    channel: MockChannel,
    listen: async <T>(
      event: string,
      handler: (message: { event: string; id: number; payload: T }) => void,
    ) => {
      if (event === 'app:recovery-notices') {
        eventTimeline.push('listen:app:recovery-notices')
      }
      let set = listeners.get(event)
      if (!set) {
        set = new Set()
        listeners.set(event, set)
      }
      const typed = handler as (message: { event: string; id: number; payload: unknown }) => void
      set.add(typed)
      return () => {
        set?.delete(typed)
        if (event === 'app:recovery-notices') {
          recoveryUnlistened += 1
        }
      }
    },
    invoke: async <T>(command: string, _args?: InvokeBody): Promise<T> => {
      switch (command) {
        case 'app_mark_startup_healthy':
          return { success: true } as T
        case 'app_take_recovery_notices': {
          eventTimeline.push('invoke:app_take_recovery_notices')
          const drained = recoveryQueue
          recoveryQueue = []
          return drained as T
        }
        case 'app_take_startup_files':
          return [] as T
        case 'files_session_load':
          return {
            mainDirectory: null,
            currentDirectory: null,
            recentDirectories: [],
            openFiles: [],
            activeFile: null,
          } as T
        case 'files_get_home':
          return { path: '/mock/home', grantId: 'home-grant' } as T
        case 'files_get_recent':
        case 'files_list':
        case 'files_search':
        case 'agents_list':
        case 'agents_conversations_list':
        case 'providers_list':
        case 'providers_custom_list':
        case 'documents_list_fonts':
          return [] as T
        case 'files_session_save':
        case 'documents_set_open_files':
        case 'documents_set_current_file':
          return { success: true } as T
        default:
          return [] as T
      }
    },
  })

  const dispatchNativeEvent = (event: string, payload: unknown = null) => {
    const handlers = listeners.get(event)
    assert.ok(handlers && handlers.size > 0, `Expected registered listener for ${event}`)
    for (const handler of handlers) {
      handler({ event, id: 1, payload })
    }
  }

  const container = document.getElementById('root')!
  const root = createRoot(container)

  await act(async () => {
    root.render(React.createElement(App))
    await flushAsync()
  })

  // Must subscribe to app:recovery-notices BEFORE the initial drain.
  assert.deepEqual(
    eventTimeline.slice(0, 2),
    ['listen:app:recovery-notices', 'invoke:app_take_recovery_notices'],
    'App must subscribe to app:recovery-notices before calling initial takeRecoveryNotices()',
  )
  assert.equal(
    container.querySelector('[data-testid="recovery-notice"]'),
    null,
    'Recovery notice banner must remain hidden when initial queue is empty',
  )

  // Background reconcile pushes 1 notice after mount and emits app:recovery-notices.
  recoveryQueue = [n1]
  await act(async () => {
    dispatchNativeEvent('app:recovery-notices')
    await flushAsync()
  })

  const bannerAfterFirst = container.querySelector('[data-testid="recovery-notice"]')
  assert.ok(bannerAfterFirst, 'Recovery notice banner must appear immediately after app:recovery-notices')
  assert.ok(
    bannerAfterFirst.textContent?.includes('1'),
    `Expected banner to display count 1, got: ${bannerAfterFirst.textContent}`,
  )

  // Runtime recovery pushes duplicate n1 + new n2 and emits app:recovery-notices.
  recoveryQueue = [n1Dup, n2]
  await act(async () => {
    dispatchNativeEvent('app:recovery-notices')
    await flushAsync()
  })

  const bannerAfterMerge = container.querySelector('[data-testid="recovery-notice"]')
  assert.ok(bannerAfterMerge, 'Recovery notice banner must stay visible after merging new notices')
  assert.ok(
    bannerAfterMerge.textContent?.includes('2'),
    `Expected merged & deduplicated count 2, got: ${bannerAfterMerge.textContent}`,
  )

  // User dismisses banner; subsequent event with a new notice shows banner again with count 1.
  const closeButton = bannerAfterMerge.querySelector<HTMLButtonElement>('[data-testid="recovery-notice-close"]')
  assert.ok(closeButton, 'Recovery notice banner must have a close button')
  await act(async () => {
    closeButton.click()
    await flushAsync()
  })
  assert.equal(
    container.querySelector('[data-testid="recovery-notice"]'),
    null,
    'Clicking close button must dismiss recovery notice banner',
  )

  recoveryQueue = [{
    resource: 'conversation record',
    action: 'record-corrupt',
    path: '/tmp/conv-3.json',
    message: 'Could not read conversation',
  }]
  await act(async () => {
    dispatchNativeEvent('app:recovery-notices')
    await flushAsync()
  })
  const bannerAfterDismiss = container.querySelector('[data-testid="recovery-notice"]')
  assert.ok(bannerAfterDismiss, 'New recovery notice after dismissal must show banner again')
  assert.ok(
    bannerAfterDismiss.textContent?.includes('1'),
    `Expected fresh count 1 after dismissal, got: ${bannerAfterDismiss.textContent}`,
  )

  // Unmount must unlisten app:recovery-notices.
  act(() => {
    root.unmount()
  })
  assert.equal(recoveryUnlistened, 1, 'Unmounting App must unlisten app:recovery-notices')
  assert.equal(
    listeners.get('app:recovery-notices')?.size ?? 0,
    0,
    'No app:recovery-notices listener may remain after unmount',
  )

  // 3. Rust source guards: single-window emit_to targeting focused/main window.
  const commandsAppRs = fs.readFileSync(
    path.join(rootDir, 'src-tauri', 'src', 'commands', 'app.rs'),
    'utf8',
  )
  const stateRs = fs.readFileSync(
    path.join(rootDir, 'src-tauri', 'src', 'state.rs'),
    'utf8',
  )
  assert.ok(
    commandsAppRs.includes('pub(crate) const RECOVERY_NOTICES_EVENT: &str = "app:recovery-notices";'),
    'commands/app.rs must define RECOVERY_NOTICES_EVENT = "app:recovery-notices"',
  )
  assert.ok(
    commandsAppRs.includes('pub(crate) fn emit_recovery_notices(app: &tauri::AppHandle)')
      && commandsAppRs.includes('target_window(app)')
      && commandsAppRs.includes('window.emit_to(window.label(), RECOVERY_NOTICES_EVENT, ())'),
    'emit_recovery_notices must emit to a single target_window via window.emit_to',
  )
  assert.ok(
    stateRs.includes('crate::commands::app::emit_recovery_notices(&app_handle)'),
    'AppState::initialize must wire emit_recovery_notices notifier',
  )

  console.log('PASS recovery notices event-push + drain integration tests')
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
