import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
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
  NATIVE_MENU_SHORTCUT_BINDINGS,
  buildNativeMenuAccelerators,
  chordToNativeAccelerator,
} from '../src/lib/office-shortcuts/native-menu-sync'
import {
  desktopApi,
  hasActiveNativeFileDialog,
} from '../src/platform/desktop'
import { configureTauriBindings } from '../src/platform/transport'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function setupDomEnv(html = '<div id="host"></div>') {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { url: 'http://localhost/' })
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
  }
  const originals = Object.entries(globals).map(([key, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    return [key, descriptor] as const
  })
  return {
    dom,
    cleanup() {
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
const asyncTests: Array<() => Promise<void>> = []

function test(name: string, fn: () => void) {
  try {
    fn()
    console.log(`PASS  ${name}`)
    passed += 1
  } catch (err) {
    console.error(`FAIL  ${name}`)
    console.error(err)
    process.exitCode = 1
  }
}

function asyncTest(name: string, fn: () => Promise<void>) {
  asyncTests.push(async () => {
    try {
      await fn()
      console.log(`PASS  ${name}`)
      passed += 1
    } catch (err) {
      console.error(`FAIL  ${name}`)
      console.error(err)
      process.exitCode = 1
    }
  })
}

test('shouldIgnoreNativeMenuAction returns false safely when document is unavailable', () => {
  assert.equal(shouldIgnoreNativeMenuAction(), false)
  assert.equal(isShortcutRecorderFocused(null), false)
  assert.equal(isDocumentImeComposing(null), false)
})

test('shouldIgnoreNativeMenuAction blocks when an active modal dialog is open and ignores hidden/inert/modeless dialogs', () => {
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

test('shouldIgnoreNativeMenuAction blocks while focus is on or inside [data-shortcut-recorder]', () => {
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

test('shouldIgnoreNativeMenuAction blocks during active IME composition and resumes after compositionend', () => {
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

test('chordToNativeAccelerator and buildNativeMenuAccelerators map defaults, custom rebinds, and cleared bindings', () => {
  assert.equal(chordToNativeAccelerator('Ctrl+S'), 'CmdOrCtrl+S')
  assert.equal(chordToNativeAccelerator('Ctrl+Shift+S'), 'CmdOrCtrl+Shift+S')
  assert.equal(chordToNativeAccelerator('Ctrl+Alt+R'), 'CmdOrCtrl+Alt+R')
  assert.equal(chordToNativeAccelerator('Ctrl+='), 'CmdOrCtrl+=')
  assert.equal(chordToNativeAccelerator('Ctrl+-'), 'CmdOrCtrl+-')
  assert.equal(chordToNativeAccelerator('Ctrl++'), 'CmdOrCtrl+Plus')
  assert.equal(chordToNativeAccelerator('Ctrl+Shift+Space'), 'CmdOrCtrl+Shift+Space')
  assert.equal(chordToNativeAccelerator('F12'), 'F12')
  assert.equal(chordToNativeAccelerator(''), null)
  assert.equal(chordToNativeAccelerator('   '), null)
  assert.equal(chordToNativeAccelerator(null), null)

  assert.equal('quit-app' in NATIVE_MENU_SHORTCUT_BINDINGS, false)
  assert.equal('close-window' in NATIVE_MENU_SHORTCUT_BINDINGS, false)

  const defaults = buildNativeMenuAccelerators({})
  assert.deepEqual(defaults, {
    'open-file': 'CmdOrCtrl+O',
    save: 'CmdOrCtrl+S',
    'save-as': 'CmdOrCtrl+Shift+S',
    print: 'CmdOrCtrl+P',
    'reset-zoom': 'CmdOrCtrl+0',
    'zoom-in': 'CmdOrCtrl+=',
    'zoom-out': 'CmdOrCtrl+-',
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
})

test('App.tsx and AgentSidebar.tsx guard all non-lifecycle native menu listeners and sync macOS accelerators', () => {
  const appSrc = fs.readFileSync(path.join(rootDir, 'src/App.tsx'), 'utf8')
  const sidebarSrc = fs.readFileSync(path.join(rootDir, 'src/components/agent/AgentSidebar.tsx'), 'utf8')

  const menuMatches = [...appSrc.matchAll(/subscribeDesktopEvent\('menu:[^']+',\s*(?:async\s*)?\(\)\s*=>\s*\{([\s\S]*?)\n\s*\}\)/g)]
  assert.ok(menuMatches.length >= 16, `expected at least 16 menu:* listeners in App.tsx, found ${menuMatches.length}`)
  for (const match of menuMatches) {
    assert.match(
      match[1] ?? '',
      /if\s*\(\s*shouldIgnoreNativeMenuAction\(\)\s*\)\s*return/,
      `menu listener missing shouldIgnoreNativeMenuAction() guard: ${match[0].slice(0, 80)}`,
    )
  }

  assert.match(appSrc, /syncNativeMenuAccelerators/)
  assert.match(appSrc, /CHORD_OVERRIDES_EVENT/)
  assert.match(sidebarSrc, /shouldIgnoreNativeMenuAction/)
  assert.match(sidebarSrc, /openNewAgent\s*=\s*\(\)\s*=>\s*\{\s*if\s*\(\s*shouldIgnoreNativeMenuAction\(\)\s*\)\s*return/)
  assert.match(sidebarSrc, /runMultiAgent\s*=\s*\(\)\s*=>\s*\{\s*if\s*\(\s*shouldIgnoreNativeMenuAction\(\)\s*\)\s*return/)
})

asyncTest('shouldIgnoreNativeMenuAction blocks while selectFile/selectFolder/selectAttachments/selectSaveFile are pending and resets on resolve or reject', async () => {
  type Deferred = {
    resolve: (value: unknown) => void
    reject: (reason?: unknown) => void
  }

  const dialogCases: Array<{
    name: string
    invoke: () => Promise<unknown>
    resolvedValue: unknown
  }> = [
    {
      name: 'selectFile',
      invoke: () => desktopApi.files.selectFile('all'),
      resolvedValue: null,
    },
    {
      name: 'selectFolder',
      invoke: () => desktopApi.files.selectFolder(),
      resolvedValue: null,
    },
    {
      name: 'selectAttachments',
      invoke: () => desktopApi.files.selectAttachments(),
      resolvedValue: [],
    },
    {
      name: 'selectSaveFile',
      invoke: () => desktopApi.files.selectSaveFile('report.docx'),
      resolvedValue: null,
    },
  ]

  try {
    for (const dialogCase of dialogCases) {
      let deferred: Deferred | undefined
      configureTauriBindings({
        invoke: <T>() => new Promise<T>((resolve, reject) => {
          deferred = {
            resolve: (value) => resolve(value as T),
            reject,
          }
        }),
      })

      assert.equal(hasActiveNativeFileDialog(), false, `${dialogCase.name}: idle before resolve case`)
      assert.equal(shouldIgnoreNativeMenuAction(), false, `${dialogCase.name}: menu enabled before resolve case`)

      const pendingResolve = dialogCase.invoke()
      assert.equal(hasActiveNativeFileDialog(), true, `${dialogCase.name}: active while pending`)
      assert.equal(shouldIgnoreNativeMenuAction(), true, `${dialogCase.name}: menu ignored while pending`)

      deferred?.resolve(dialogCase.resolvedValue)
      await pendingResolve
      assert.equal(hasActiveNativeFileDialog(), false, `${dialogCase.name}: inactive after resolve`)
      assert.equal(shouldIgnoreNativeMenuAction(), false, `${dialogCase.name}: menu re-enabled after resolve`)

      let rejectDeferred: Deferred | undefined
      configureTauriBindings({
        invoke: <T>() => new Promise<T>((resolve, reject) => {
          rejectDeferred = {
            resolve: (value) => resolve(value as T),
            reject,
          }
        }),
      })

      const pendingReject = dialogCase.invoke()
      assert.equal(hasActiveNativeFileDialog(), true, `${dialogCase.name}: active while pending before reject`)
      assert.equal(shouldIgnoreNativeMenuAction(), true, `${dialogCase.name}: menu ignored before reject`)

      rejectDeferred?.reject(new Error(`${dialogCase.name} failed`))
      await assert.rejects(pendingReject)
      assert.equal(hasActiveNativeFileDialog(), false, `${dialogCase.name}: inactive after reject`)
      assert.equal(shouldIgnoreNativeMenuAction(), false, `${dialogCase.name}: menu re-enabled after reject`)
    }
  } finally {
    configureTauriBindings(undefined)
  }
})

async function runAllAsyncTests(): Promise<void> {
  for (const runAsyncTest of asyncTests) {
    await runAsyncTest()
  }
  if (!process.exitCode) {
    console.log(`ALL ${passed} native menu guard & accelerator sync tests passed`)
  }
}

runAllAsyncTests().catch((err: unknown) => {
  console.error(err)
  process.exitCode = 1
})
