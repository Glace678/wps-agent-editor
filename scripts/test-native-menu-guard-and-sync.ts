import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import {
  isShortcutRecorderFocused,
  shouldIgnoreNativeMenuAction,
} from '../src/lib/app-menu-events'
import {
  __resetImeCompositionStateForTests,
  ensureImeCompositionTracking,
  isDocumentImeComposing,
} from '../src/lib/ime'
import {
  ALL_SYNCABLE_NATIVE_MENU_IDS,
  NATIVE_MENU_SHORTCUT_BINDINGS,
  buildEffectiveNativeMenuAccelerators,
  buildNativeMenuAccelerators,
  buildSuspendedNativeMenuAccelerators,
  chordToNativeAccelerator,
  findShortcutConflicts,
  getShortcutCommandTranslationKey,
  isNativeMenuAcceleratorsSuspended,
  loadChordOverrides,
  resolveOfficeShortcut,
  saveChordOverrides,
  setNativeMenuAcceleratorsSuspended,
  subscribeNativeMenuSuspension,
} from '../src/lib/office-shortcuts'
import { ShortcutSettingsPanel } from '../src/components/shortcuts/ShortcutSettingsPanel'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function setupDomEnv(html = '<div id="host"></div>') {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { url: 'http://localhost/' })
  dom.window.HTMLElement.prototype.attachEvent = () => {}
  dom.window.HTMLElement.prototype.detachEvent = () => {}
  dom.window.HTMLElement.prototype.checkVisibility = () => true

  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    requestAnimationFrame: (cb: (ts: number) => void) => dom.window.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => dom.window.clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const originals = Object.entries(globals).map(([key, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    return [key, descriptor] as const
  })
  return {
    dom,
    cleanup() {
      setNativeMenuAcceleratorsSuspended(false)
      __resetImeCompositionStateForTests(dom.window.document)
      for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else delete (globalThis as Record<string, unknown>)[key]
      }
      dom.window.close()
    },
  }
}

let passed = 0
async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn()
    console.log(`PASS  ${name}`)
    passed += 1
  } catch (err) {
    console.error(`FAIL  ${name}`)
    console.error(err)
    process.exitCode = 1
  }
}

async function main() {
await test('shouldIgnoreNativeMenuAction returns false safely when document is unavailable', () => {
  assert.equal(shouldIgnoreNativeMenuAction(), false)
  assert.equal(isShortcutRecorderFocused(null), false)
  assert.equal(isDocumentImeComposing(null), false)
})

await test('shouldIgnoreNativeMenuAction blocks when an active modal dialog is open and ignores hidden/inert/modeless dialogs', () => {
  const { cleanup } = setupDomEnv('<div id="editor"><textarea id="txt"></textarea></div>')
  try {
    assert.equal(shouldIgnoreNativeMenuAction(), false)

    const modeless = document.createElement('div')
    modeless.setAttribute('role', 'dialog')
    modeless.setAttribute('aria-modal', 'false')
    document.body.appendChild(modeless)
    assert.equal(shouldIgnoreNativeMenuAction(), false)

    const hiddenModal = document.createElement('div')
    hiddenModal.setAttribute('role', 'dialog')
    hiddenModal.setAttribute('aria-modal', 'true')
    hiddenModal.setAttribute('hidden', '')
    document.body.appendChild(hiddenModal)
    assert.equal(shouldIgnoreNativeMenuAction(), false)

    const inertWrapper = document.createElement('div')
    inertWrapper.setAttribute('inert', '')
    const inertModal = document.createElement('div')
    inertModal.setAttribute('role', 'dialog')
    inertModal.setAttribute('aria-modal', 'true')
    inertWrapper.appendChild(inertModal)
    document.body.appendChild(inertWrapper)
    assert.equal(shouldIgnoreNativeMenuAction(), false)

    const activeModal = document.createElement('div')
    activeModal.setAttribute('role', 'dialog')
    activeModal.setAttribute('aria-modal', 'true')
    document.body.appendChild(activeModal)
    assert.equal(shouldIgnoreNativeMenuAction(), true)

    activeModal.remove()
    assert.equal(shouldIgnoreNativeMenuAction(), false)
  } finally {
    cleanup()
  }
})

await test('shouldIgnoreNativeMenuAction blocks while focus is on or inside [data-shortcut-recorder]', () => {
  const { cleanup } = setupDomEnv(`
    <div id="recorder-box" data-shortcut-recorder>
      <input id="nested-recorder-input" type="text" />
    </div>
    <input id="direct-recorder" data-shortcut-recorder type="text" />
    <input id="regular-input" type="text" />
  `)
  try {
    const regular = document.getElementById('regular-input') as HTMLInputElement
    const direct = document.getElementById('direct-recorder') as HTMLInputElement
    const nested = document.getElementById('nested-recorder-input') as HTMLInputElement

    regular.focus()
    assert.equal(isShortcutRecorderFocused(), false)
    assert.equal(shouldIgnoreNativeMenuAction(), false)

    direct.focus()
    assert.equal(isShortcutRecorderFocused(), true)
    assert.equal(shouldIgnoreNativeMenuAction(), true)

    nested.focus()
    assert.equal(isShortcutRecorderFocused(), true)
    assert.equal(shouldIgnoreNativeMenuAction(), true)

    regular.focus()
    assert.equal(isShortcutRecorderFocused(), false)
    assert.equal(shouldIgnoreNativeMenuAction(), false)
  } finally {
    cleanup()
  }
})

await test('shouldIgnoreNativeMenuAction blocks during active IME composition and resumes after compositionend', () => {
  const { dom, cleanup } = setupDomEnv('<textarea id="editor-input"></textarea>')
  try {
    const input = document.getElementById('editor-input') as HTMLTextAreaElement
    ensureImeCompositionTracking(document)
    input.focus()
    assert.equal(shouldIgnoreNativeMenuAction(), false)

    input.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }))
    assert.equal(isDocumentImeComposing(document), true)
    assert.equal(shouldIgnoreNativeMenuAction(), true)

    input.dispatchEvent(new dom.window.Event('compositionend', { bubbles: true }))
    assert.equal(isDocumentImeComposing(document), false)
    assert.equal(shouldIgnoreNativeMenuAction(), false)
  } finally {
    cleanup()
  }
})

await test('chordToNativeAccelerator and buildNativeMenuAccelerators cover all 11 non-lifecycle items, rebinds, unbinds, and suspension', () => {
  assert.equal(chordToNativeAccelerator('Ctrl+S'), 'CmdOrCtrl+S')
  assert.equal(chordToNativeAccelerator('Ctrl+Shift+S'), 'CmdOrCtrl+Shift+S')
  assert.equal(chordToNativeAccelerator('Ctrl+Alt+R'), 'CmdOrCtrl+Alt+R')
  assert.equal(chordToNativeAccelerator('Ctrl+='), 'CmdOrCtrl+=')
  assert.equal(chordToNativeAccelerator('Ctrl+-'), 'CmdOrCtrl+-')
  assert.equal(chordToNativeAccelerator('Ctrl++'), 'CmdOrCtrl+Plus')
  assert.equal(chordToNativeAccelerator('Ctrl+Shift+Space'), 'CmdOrCtrl+Shift+Space')
  assert.equal(chordToNativeAccelerator('F11'), 'F11')
  assert.equal(chordToNativeAccelerator('F12'), 'F12')
  assert.equal(chordToNativeAccelerator(''), null)
  assert.equal(chordToNativeAccelerator('   '), null)
  assert.equal(chordToNativeAccelerator(null), null)

  assert.equal('quit-app' in NATIVE_MENU_SHORTCUT_BINDINGS, false)
  assert.equal('close-window' in NATIVE_MENU_SHORTCUT_BINDINGS, false)
  assert.equal(ALL_SYNCABLE_NATIVE_MENU_IDS.includes('quit-app'), false)
  assert.equal(ALL_SYNCABLE_NATIVE_MENU_IDS.includes('close-window'), false)

  const defaults = buildNativeMenuAccelerators({})
  assert.deepEqual(defaults, {
    'open-file': 'CmdOrCtrl+O',
    'open-folder': 'CmdOrCtrl+Shift+O',
    save: 'CmdOrCtrl+S',
    'save-as': 'CmdOrCtrl+Shift+S',
    print: 'CmdOrCtrl+P',
    reload: 'CmdOrCtrl+R',
    'reset-zoom': 'CmdOrCtrl+0',
    'zoom-in': 'CmdOrCtrl+=',
    'zoom-out': 'CmdOrCtrl+-',
    'toggle-fullscreen': 'F11',
    'run-multi-agent': 'CmdOrCtrl+Shift+A',
  })

  const rebound = buildNativeMenuAccelerators({
    'view.zoomReset': 'Ctrl+Alt+R',
    'view.zoomIn': 'Ctrl+Alt+I',
    'file.print': '',
    'file.saveAs': null,
  })
  assert.equal(rebound['reset-zoom'], 'CmdOrCtrl+Alt+R')
  assert.equal(rebound['zoom-in'], 'CmdOrCtrl+Alt+I')
  assert.equal(rebound.print, null)
  assert.equal(rebound['save-as'], null)
  assert.equal(rebound.save, 'CmdOrCtrl+S')
  assert.equal(rebound['open-folder'], 'CmdOrCtrl+Shift+O')
  assert.equal(rebound.reload, 'CmdOrCtrl+R')
  assert.equal(rebound['toggle-fullscreen'], 'F11')
  assert.equal(rebound['run-multi-agent'], 'CmdOrCtrl+Shift+A')

  const suspended = buildSuspendedNativeMenuAccelerators()
  assert.deepEqual(suspended, {
    'open-file': null,
    'open-folder': null,
    save: null,
    'save-as': null,
    print: null,
    reload: null,
    'reset-zoom': null,
    'zoom-in': null,
    'zoom-out': null,
    'toggle-fullscreen': null,
    'run-multi-agent': null,
  })
  assert.deepEqual(buildEffectiveNativeMenuAccelerators({}, true), suspended)
  assert.deepEqual(buildEffectiveNativeMenuAccelerators({}, false), defaults)
})

await test('findShortcutConflicts detects all non-catalog native menu accelerators with valid menu.* i18n keys', () => {
  const cases = [
    { chord: 'Ctrl+Shift+O', expectedId: 'nativeMenu.openFolder', expectedKey: 'menu.openFolder' },
    { chord: 'Ctrl+R', expectedId: 'nativeMenu.reload', expectedKey: 'menu.reload' },
    { chord: 'F11', expectedId: 'nativeMenu.toggleFullscreen', expectedKey: 'menu.toggleFullscreen' },
    { chord: 'Ctrl+Shift+A', expectedId: 'nativeMenu.runMultiAgent', expectedKey: 'menu.runMultiAgent' },
  ] as const

  for (const { chord, expectedId, expectedKey } of cases) {
    const conflicts = findShortcutConflicts('file.save', chord, {})
    assert.ok(
      conflicts.some((binding) => binding.id === expectedId),
      `expected findShortcutConflicts('file.save', '${chord}') to include ${expectedId}`,
    )
    assert.equal(getShortcutCommandTranslationKey(expectedId), expectedKey)
  }
})

await test('loadChordOverrides round-trips explicit empty-string unbinds consistently with native-menu-sync and matching', () => {
  const { cleanup } = setupDomEnv()
  try {
    saveChordOverrides({
      'file.print': '',
      'view.zoomReset': 'Ctrl+Alt+R',
    })
    const loaded = loadChordOverrides()
    assert.deepEqual(loaded, {
      'file.print': '',
      'view.zoomReset': 'Ctrl+Alt+R',
    })

    const nativePayload = buildNativeMenuAccelerators(loaded)
    assert.equal(nativePayload.print, null)
    assert.equal(nativePayload['reset-zoom'], 'CmdOrCtrl+Alt+R')

    // Unbound file.print does not match Ctrl+P and does not block another binding from using Ctrl+P.
    assert.equal(
      resolveOfficeShortcut(
        { key: 'p', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
        'word',
        loaded,
      ),
      null,
    )
    assert.equal(
      findShortcutConflicts('file.new', 'Ctrl+P', loaded).some((b) => b.id === 'file.print'),
      false,
    )
  } finally {
    saveChordOverrides({})
    cleanup()
  }
})

await test('ShortcutSettingsPanel suspends native menu accelerators on focus and restores idempotently on blur, Escape, window.blur, and unmount', async () => {
  const { dom, cleanup } = setupDomEnv('<div id="root"></div>')
  const transitions: boolean[] = []
  const unsubscribe = subscribeNativeMenuSuspension((suspended) => {
    transitions.push(suspended)
  })
  const rootEl = dom.window.document.getElementById('root')!
  const root = createRoot(rootEl)

  try {
    // Idempotency check on controller directly
    assert.equal(isNativeMenuAcceleratorsSuspended(), false)
    assert.equal(setNativeMenuAcceleratorsSuspended(false), false)
    assert.deepEqual(transitions, [])

    await act(async () => {
      root.render(createElement(ShortcutSettingsPanel))
    })

    const recorders = Array.from(
      dom.window.document.querySelectorAll('input[data-shortcut-recorder]'),
    ) as HTMLInputElement[]
    assert.ok(recorders.length >= 2)
    const first = recorders[0]
    const second = recorders[1]

    // 1. Focus recorder -> suspends
    await act(async () => {
      first.focus()
    })
    assert.equal(isNativeMenuAcceleratorsSuspended(), true)
    assert.deepEqual(transitions, [true])

    // 2. Blur recorder -> restores
    await act(async () => {
      first.blur()
    })
    assert.equal(isNativeMenuAcceleratorsSuspended(), false)
    assert.deepEqual(transitions, [true, false])

    // 3. Focus -> Escape cancels and restores
    await act(async () => {
      first.focus()
    })
    assert.equal(isNativeMenuAcceleratorsSuspended(), true)
    await act(async () => {
      first.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.equal(isNativeMenuAcceleratorsSuspended(), false)
    assert.deepEqual(transitions, [true, false, true, false])

    // 4. Focus -> window.blur restores
    await act(async () => {
      first.focus()
    })
    assert.equal(isNativeMenuAcceleratorsSuspended(), true)
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.Event('blur'))
    })
    assert.equal(isNativeMenuAcceleratorsSuspended(), false)
    assert.deepEqual(transitions, [true, false, true, false, true, false])

    // 5. Focus -> unmount while recording forces restore
    await act(async () => {
      second.focus()
    })
    assert.equal(isNativeMenuAcceleratorsSuspended(), true)
    await act(async () => {
      root.unmount()
    })
    assert.equal(isNativeMenuAcceleratorsSuspended(), false)
    assert.deepEqual(transitions, [true, false, true, false, true, false, true, false])
  } finally {
    unsubscribe()
    setNativeMenuAcceleratorsSuspended(false)
    cleanup()
  }
})

await test('Static audit: app.rs, App.tsx, use-native-close-guard.ts, AgentSidebar.tsx, and AppMenuBar.tsx satisfy unified guard & sync contracts', () => {
  const appSrc = fs.readFileSync(path.join(rootDir, 'src/App.tsx'), 'utf8')
  const sidebarSrc = fs.readFileSync(path.join(rootDir, 'src/components/agent/AgentSidebar.tsx'), 'utf8')
  const closeGuardSrc = fs.readFileSync(path.join(rootDir, 'src/lib/use-native-close-guard.ts'), 'utf8')
  const menuBarSrc = fs.readFileSync(path.join(rootDir, 'src/components/layout/AppMenuBar.tsx'), 'utf8')
  const rustAppSrc = fs.readFileSync(path.join(rootDir, 'src-tauri/src/commands/app.rs'), 'utf8')
  const rustProductionSrc = rustAppSrc.split('#[cfg(test)]')[0] ?? rustAppSrc

  // 1. All menu:* listeners in App.tsx (including menu:toggle-fullscreen) must be guarded.
  const menuMatches = [...appSrc.matchAll(/subscribeDesktopEvent\('menu:([^']+)',\s*(?:async\s*)?\(\)\s*=>\s*\{([\s\S]*?)\n\s*\}\)/g)]
  assert.ok(menuMatches.length >= 17, `expected at least 17 menu:* listeners in App.tsx, found ${menuMatches.length}`)
  const guardedMenuEvents = new Set<string>()
  for (const match of menuMatches) {
    guardedMenuEvents.add(match[1] ?? '')
    assert.match(
      match[2] ?? '',
      /if\s*\(\s*shouldIgnoreNativeMenuAction\(\)\s*\)\s*return/,
      `menu listener missing shouldIgnoreNativeMenuAction() guard: ${match[0].slice(0, 80)}`,
    )
  }
  assert.ok(guardedMenuEvents.has('toggle-fullscreen'), 'App.tsx must subscribe to guarded menu:toggle-fullscreen')

  assert.match(appSrc, /syncNativeMenuAccelerators/)
  assert.match(appSrc, /buildEffectiveNativeMenuAccelerators/)
  assert.match(appSrc, /subscribeNativeMenuSuspension/)
  assert.match(appSrc, /CHORD_OVERRIDES_EVENT/)
  assert.match(sidebarSrc, /shouldIgnoreNativeMenuAction/)
  assert.match(sidebarSrc, /openNewAgent\s*=\s*\(\)\s*=>\s*\{\s*if\s*\(\s*shouldIgnoreNativeMenuAction\(\)\s*\)\s*return/)
  assert.match(sidebarSrc, /runMultiAgent\s*=\s*\(\)\s*=>\s*\{\s*if\s*\(\s*shouldIgnoreNativeMenuAction\(\)\s*\)\s*return/)

  // 2. use-native-close-guard.ts must guard RELOAD_REQUEST_EVENT while keeping CLOSE/QUIT unguarded.
  const reloadHandler = /\[RELOAD_REQUEST_EVENT,\s*\(payload\)\s*=>\s*\{([\s\S]*?)\}\s*\]/.exec(closeGuardSrc)
  assert.ok(reloadHandler, 'RELOAD_REQUEST_EVENT handler must exist in use-native-close-guard.ts')
  assert.match(reloadHandler[1] ?? '', /if\s*\(\s*shouldIgnoreNativeMenuAction\(\)\s*\)\s*return/)

  const closeHandler = /\[CLOSE_REQUESTED_EVENT,\s*\(\)\s*=>\s*\{([\s\S]*?)\}\s*\]/.exec(closeGuardSrc)
  assert.ok(closeHandler, 'CLOSE_REQUESTED_EVENT handler must exist')
  assert.doesNotMatch(closeHandler[1] ?? '', /shouldIgnoreNativeMenuAction/)

  const quitHandler = /\[QUIT_REQUESTED_EVENT,\s*\(\)\s*=>\s*\{([\s\S]*?)\}\s*\]/.exec(closeGuardSrc)
  assert.ok(quitHandler, 'QUIT_REQUESTED_EVENT handler must exist')
  assert.doesNotMatch(quitHandler[1] ?? '', /shouldIgnoreNativeMenuAction/)

  // 3. Rust app.rs: no direct ToggleFullscreen bypass, and all non-lifecycle macOS menu items
  // with accelerators are covered by SYNCABLE_NATIVE_MENU_IDS and frontend guards.
  assert.doesNotMatch(rustProductionSrc, /MenuActionDispatch::ToggleFullscreen/)

  const syncableBlockMatch = /const\s+SYNCABLE_NATIVE_MENU_IDS:\s*&\[&str\]\s*=\s*&\[([\s\S]*?)\];/.exec(rustProductionSrc)
  assert.ok(syncableBlockMatch, 'SYNCABLE_NATIVE_MENU_IDS must exist in app.rs')
  const rustSyncableIds = [...(syncableBlockMatch[1] ?? '').matchAll(/"([^"]+)"/g)].map((m) => m[1])
  assert.deepEqual(
    rustSyncableIds,
    [...ALL_SYNCABLE_NATIVE_MENU_IDS],
    'Rust SYNCABLE_NATIVE_MENU_IDS must match frontend ALL_SYNCABLE_NATIVE_MENU_IDS',
  )

  const lifecycleIds = new Set(['quit-app', 'close-window'])
  const reloadIds = new Set(['reload', 'force-reload'])
  const specMatches = [
    ...rustProductionSrc.matchAll(/NativeMenuItemSpec\s*\{\s*id:\s*"([^"]+)",\s*label:\s*"[^"]+",[\s\S]*?accelerator:\s*(Some\("[^"]+"\)|None),?\s*\}/g),
  ]
  assert.equal(specMatches.length, 16, `expected 16 custom macOS NativeMenuItemSpec entries, found ${specMatches.length}`)
  for (const spec of specMatches) {
    const id = spec[1]
    const accel = spec[2]
    if (lifecycleIds.has(id)) continue
    if (!reloadIds.has(id)) {
      assert.ok(
        guardedMenuEvents.has(id),
        `non-lifecycle macOS menu item '${id}' must have a guarded menu:${id} listener in App.tsx`,
      )
    }
    if (accel !== 'None') {
      assert.ok(
        rustSyncableIds.includes(id),
        `non-lifecycle macOS menu item '${id}' with accelerator ${accel} must be in SYNCABLE_NATIVE_MENU_IDS`,
      )
    }
  }

  // 4. AppMenuBar.tsx must not display stale Ctrl+Alt+R hint for force-reload.
  assert.doesNotMatch(menuBarSrc, /'force-reload',\s*'menu\.forceReload',\s*shortcutLabel\(/)
  assert.match(menuBarSrc, /\['force-reload',\s*'menu\.forceReload'\]/)
})

if (!process.exitCode) {
  console.log(`ALL ${passed} native menu guard & accelerator sync tests passed`)
}
}

void main().catch((err) => {
  console.error(err)
  process.exitCode = 1
})
