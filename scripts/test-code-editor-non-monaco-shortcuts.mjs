/**
 * Regression tests for CodeEditor document & tab shortcuts routed via
 * useGlobalOfficeShortcutListener + OFFICE_SHORTCUT_CATALOG:
 * - context="code" resolves nav.nextTab / nav.previousTab / file.save / file.close
 * - Dispatch matrix across .monaco-editor, [data-testid="code-inline-chat"] textarea,
 *   toolbar button, and status bar inside [data-code-editor-root]
 * - Non-Monaco surfaces dispatch save/close/nextTab/previousTab/open/saveAs/newWindow/print
 *   and preventDefault + stopPropagation without disturbing inline chat textarea value or focus
 * - Native editing chords (Ctrl+A/C/V/Z) in inline chat textarea pass through untouched
 * - .monaco-editor keeps full ownership of Ctrl+S/W/Tab/Shift+Tab/F/D/F12 (only zoom routes globally)
 * - macOS platform: Cmd+S/W/Tab/Shift+Tab dispatch, physical Ctrl+S/W/Tab/Shift+Tab pass through
 * - IME composition guard (isComposing / keyCode 229) passes through untouched
 * - Terminal (.xterm) isolation stays untouched
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import {
  __setActiveForTests,
  getCatalogBindingsForContext,
  useGlobalOfficeShortcutListener,
} from '../src/lib/office-shortcuts/index.ts'
import { resolveActiveOfficeShortcut } from '../src/lib/office-shortcuts/registry.ts'
import {
  invokeDocumentZoomCommand,
  registerDocumentZoomOverride,
} from '../src/components/layout/modules/document-zoom-bridge.ts'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function setupDomEnv(html, { platform = 'Win32', userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' } = {}) {
  const dom = new JSDOM(html, { url: 'http://localhost/' })
  Object.defineProperty(dom.window.navigator, 'platform', {
    configurable: true,
    value: platform,
  })
  Object.defineProperty(dom.window.navigator, 'userAgent', {
    configurable: true,
    value: userAgent,
  })
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    KeyboardEvent: dom.window.KeyboardEvent,
    CustomEvent: dom.window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const originals = Object.entries(globals).map(([key, value]) => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    return [key, descriptor]
  })
  return {
    dom,
    cleanup() {
      for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else delete globalThis[key]
      }
      dom.window.close()
    },
  }
}

function dispatchKeyDown(dom, target, init) {
  const event = new dom.window.KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    ...init,
  })
  if (typeof init.keyCode === 'number') {
    Object.defineProperty(event, 'keyCode', { value: init.keyCode })
  }
  let stopped = false
  const originalStop = event.stopPropagation.bind(event)
  event.stopPropagation = () => {
    stopped = true
    originalStop()
  }
  target.dispatchEvent(event)
  return { event, defaultPrevented: event.defaultPrevented, stopped }
}

const CODE_EDITOR_DOM = `
  <div id="host"></div>
  <div data-code-editor-root data-testid="code-editor-root">
    <div class="toolbar">
      <button id="toolbar-btn" type="button" data-testid="code-run-button">Run</button>
    </div>
    <div class="editor-body">
      <div data-testid="monaco-editor-host">
        <div class="monaco-editor">
          <textarea id="monaco-textarea"></textarea>
        </div>
      </div>
      <div data-testid="code-inline-chat">
        <textarea id="inline-chat-textarea">Refactor helper</textarea>
      </div>
    </div>
    <div class="status-bar">
      <span id="status-bar-item" tabindex="0">UTF-8</span>
    </div>
  </div>
  <div data-testid="terminal-view">
    <div class="xterm">
      <textarea id="terminal-textarea"></textarea>
    </div>
  </div>
`

let passed = 0
async function test(name, fn) {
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

await test('catalog resolves nextTab, previousTab, save, and close in code context', async () => {
  const bindings = getCatalogBindingsForContext('code')
  const actionIds = new Set(bindings.map((b) => b.actionId))
  for (const required of ['save', 'close', 'nextTab', 'previousTab', 'open', 'saveAs', 'newWindow', 'print', 'zoomIn', 'zoomOut', 'zoomReset']) {
    assert.ok(actionIds.has(required), `code context must include ${required}`)
  }

  assert.equal(
    resolveActiveOfficeShortcut({ key: 'Tab', code: 'Tab', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }, 'code', true)?.actionId,
    'nextTab',
  )
  assert.equal(
    resolveActiveOfficeShortcut({ key: 'Tab', code: 'Tab', ctrlKey: true, metaKey: false, altKey: false, shiftKey: true }, 'code', true)?.actionId,
    'previousTab',
  )
  assert.equal(
    resolveActiveOfficeShortcut({ key: 's', code: 'KeyS', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }, 'code', true)?.actionId,
    'save',
  )
  assert.equal(
    resolveActiveOfficeShortcut({ key: 'w', code: 'KeyW', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }, 'code', true)?.actionId,
    'close',
  )
})

await test('routes Ctrl+S/W/Tab/Shift+Tab and shell doc actions on non-Monaco CodeEditor surfaces while keeping Monaco & terminal isolated', async () => {
  const { dom, cleanup } = setupDomEnv(CODE_EDITOR_DOM)
  let root
  const calls = []
  const disposeZoom = registerDocumentZoomOverride({
    zoomIn: () => calls.push('zoomIn'),
    zoomOut: () => calls.push('zoomOut'),
    zoomReset: () => calls.push('zoomReset'),
  })
  try {
    __setActiveForTests('code', {
      save: () => { calls.push('save') },
      close: () => { calls.push('close') },
      nextTab: () => { calls.push('nextTab') },
      previousTab: () => { calls.push('previousTab') },
      open: () => { calls.push('open') },
      saveAs: () => { calls.push('saveAs') },
      newWindow: () => { calls.push('newWindow') },
      print: () => { calls.push('print') },
      find: () => { calls.push('find') },
      selectAll: () => { calls.push('selectAll') },
      copy: () => { calls.push('copy') },
      paste: () => { calls.push('paste') },
      undo: () => { calls.push('undo') },
      zoomIn: () => invokeDocumentZoomCommand('zoomIn'),
      zoomOut: () => invokeDocumentZoomCommand('zoomOut'),
      zoomReset: () => invokeDocumentZoomCommand('zoomReset'),
    })
    function ListenerHost() {
      useGlobalOfficeShortcutListener(true)
      return null
    }
    root = createRoot(document.getElementById('host'))
    await act(() => root.render(createElement(ListenerHost)))

    const toolbarBtn = document.getElementById('toolbar-btn')
    const inlineChat = document.getElementById('inline-chat-textarea')
    const statusBar = document.getElementById('status-bar-item')
    const monacoTextarea = document.getElementById('monaco-textarea')
    const terminalTextarea = document.getElementById('terminal-textarea')

    const docShortcuts = [
      [{ key: 's', code: 'KeyS', ctrlKey: true }, 'save'],
      [{ key: 'w', code: 'KeyW', ctrlKey: true }, 'close'],
      [{ key: 'Tab', code: 'Tab', ctrlKey: true }, 'nextTab'],
      [{ key: 'Tab', code: 'Tab', ctrlKey: true, shiftKey: true }, 'previousTab'],
      [{ key: 'o', code: 'KeyO', ctrlKey: true }, 'open'],
      [{ key: 'S', code: 'KeyS', ctrlKey: true, shiftKey: true }, 'saveAs'],
      [{ key: 'N', code: 'KeyN', ctrlKey: true, shiftKey: true }, 'newWindow'],
      [{ key: 'p', code: 'KeyP', ctrlKey: true }, 'print'],
    ]

    // 1. Non-Monaco surfaces inside [data-code-editor-root]: toolbar, inline chat, status bar
    for (const [surfaceName, target] of [
      ['toolbar', toolbarBtn],
      ['inline-chat', inlineChat],
      ['status-bar', statusBar],
    ]) {
      calls.length = 0
      target.focus()
      for (const [init, expectedAction] of docShortcuts) {
        const res = dispatchKeyDown(dom, target, init)
        assert.equal(res.defaultPrevented, true, `${surfaceName}: ${expectedAction} must preventDefault`)
        assert.equal(res.stopped, true, `${surfaceName}: ${expectedAction} must stopPropagation`)
      }
      assert.deepEqual(
        calls,
        docShortcuts.map(([, action]) => action),
        `${surfaceName}: all document & tab actions must dispatch in order`,
      )
      if (target === inlineChat) {
        assert.equal(inlineChat.value, 'Refactor helper', 'Ctrl+S in inline chat must preserve textarea content')
        assert.equal(document.activeElement, inlineChat, 'Ctrl+S in inline chat must preserve focus')
      }
    }

    // 2. Native editing chords & Monaco-only chords in inline chat textarea pass through untouched
    calls.length = 0
    for (const init of [
      { key: 'a', code: 'KeyA', ctrlKey: true },
      { key: 'c', code: 'KeyC', ctrlKey: true },
      { key: 'v', code: 'KeyV', ctrlKey: true },
      { key: 'z', code: 'KeyZ', ctrlKey: true },
      { key: 'f', code: 'KeyF', ctrlKey: true },
      { key: 'd', code: 'KeyD', ctrlKey: true },
    ]) {
      const res = dispatchKeyDown(dom, inlineChat, init)
      assert.equal(res.defaultPrevented, false, `inline-chat Ctrl+${init.key.toUpperCase()} must not be hijacked`)
      assert.equal(res.stopped, false)
    }
    assert.deepEqual(calls, [], 'native editing chords in inline chat must not invoke global handlers')

    // 3. Inside .monaco-editor: document/tab & code editing shortcuts belong to Monaco, only zoom routes globally
    calls.length = 0
    for (const [init, label] of [
      [{ key: 's', code: 'KeyS', ctrlKey: true }, 'Ctrl+S'],
      [{ key: 'w', code: 'KeyW', ctrlKey: true }, 'Ctrl+W'],
      [{ key: 'Tab', code: 'Tab', ctrlKey: true }, 'Ctrl+Tab'],
      [{ key: 'Tab', code: 'Tab', ctrlKey: true, shiftKey: true }, 'Ctrl+Shift+Tab'],
      [{ key: 'f', code: 'KeyF', ctrlKey: true }, 'Ctrl+F'],
      [{ key: 'd', code: 'KeyD', ctrlKey: true }, 'Ctrl+D'],
      [{ key: 'F12', code: 'F12' }, 'F12'],
    ]) {
      const res = dispatchKeyDown(dom, monacoTextarea, init)
      assert.equal(res.defaultPrevented, false, `.monaco-editor ${label} must stay owned by Monaco`)
      assert.equal(res.stopped, false)
    }
    assert.deepEqual(calls, [], '.monaco-editor must not invoke global non-zoom handlers')

    const zoomRes = dispatchKeyDown(dom, monacoTextarea, { key: '=', code: 'Equal', ctrlKey: true })
    assert.equal(zoomRes.defaultPrevented, true, '.monaco-editor zoomIn must still route globally')
    assert.deepEqual(calls, ['zoomIn'])

    // 4. Terminal (.xterm) stays completely isolated
    calls.length = 0
    for (const [init, label] of [
      [{ key: 's', code: 'KeyS', ctrlKey: true }, 'Ctrl+S'],
      [{ key: 'w', code: 'KeyW', ctrlKey: true }, 'Ctrl+W'],
      [{ key: 'Tab', code: 'Tab', ctrlKey: true }, 'Ctrl+Tab'],
    ]) {
      const res = dispatchKeyDown(dom, terminalTextarea, init)
      assert.equal(res.defaultPrevented, false, `terminal ${label} must pass through`)
      assert.equal(res.stopped, false)
    }
    assert.deepEqual(calls, [])
  } finally {
    disposeZoom()
    if (root) await act(() => root.unmount())
    __setActiveForTests(null)
    cleanup()
  }
})

await test('respects macOS primary modifier (allows Cmd+S/W/Tab, passes through physical Ctrl+S/W/Tab)', async () => {
  const { dom, cleanup } = setupDomEnv(CODE_EDITOR_DOM, {
    platform: 'MacIntel',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
  })
  let root
  const calls = []
  try {
    __setActiveForTests('code', {
      save: () => { calls.push('save') },
      close: () => { calls.push('close') },
      nextTab: () => { calls.push('nextTab') },
      previousTab: () => { calls.push('previousTab') },
    })
    function ListenerHost() {
      useGlobalOfficeShortcutListener(true)
      return null
    }
    root = createRoot(document.getElementById('host'))
    await act(() => root.render(createElement(ListenerHost)))

    const inlineChat = document.getElementById('inline-chat-textarea')
    const toolbarBtn = document.getElementById('toolbar-btn')

    // Physical Ctrl on macOS must pass through untouched
    for (const target of [inlineChat, toolbarBtn]) {
      for (const init of [
        { key: 's', code: 'KeyS', ctrlKey: true, metaKey: false },
        { key: 'w', code: 'KeyW', ctrlKey: true, metaKey: false },
        { key: 'Tab', code: 'Tab', ctrlKey: true, metaKey: false },
        { key: 'Tab', code: 'Tab', ctrlKey: true, metaKey: false, shiftKey: true },
      ]) {
        const res = dispatchKeyDown(dom, target, init)
        assert.equal(res.defaultPrevented, false, `macOS physical Ctrl+${init.key} must pass through`)
        assert.equal(res.stopped, false)
      }
    }
    assert.deepEqual(calls, [], 'macOS physical Ctrl must not trigger Office actions')

    // Cmd (metaKey) on macOS must dispatch cleanly on non-Monaco surfaces
    for (const [init, expected] of [
      [{ key: 's', code: 'KeyS', metaKey: true, ctrlKey: false }, 'save'],
      [{ key: 'w', code: 'KeyW', metaKey: true, ctrlKey: false }, 'close'],
      [{ key: 'Tab', code: 'Tab', metaKey: true, ctrlKey: false }, 'nextTab'],
      [{ key: 'Tab', code: 'Tab', metaKey: true, ctrlKey: false, shiftKey: true }, 'previousTab'],
    ]) {
      const res = dispatchKeyDown(dom, inlineChat, init)
      assert.equal(res.defaultPrevented, true, `macOS Cmd+${init.key} must preventDefault`)
      assert.equal(res.stopped, true)
      assert.equal(calls[calls.length - 1], expected)
    }
    assert.deepEqual(calls, ['save', 'close', 'nextTab', 'previousTab'])
  } finally {
    if (root) await act(() => root.unmount())
    __setActiveForTests(null)
    cleanup()
  }
})

await test('passes through IME composition events in inline chat textarea without triggering save or tab switch', async () => {
  const { dom, cleanup } = setupDomEnv(CODE_EDITOR_DOM)
  let root
  const calls = []
  try {
    __setActiveForTests('code', {
      save: () => { calls.push('save') },
      close: () => { calls.push('close') },
      nextTab: () => { calls.push('nextTab') },
      previousTab: () => { calls.push('previousTab') },
    })
    function ListenerHost() {
      useGlobalOfficeShortcutListener(true)
      return null
    }
    root = createRoot(document.getElementById('host'))
    await act(() => root.render(createElement(ListenerHost)))

    const inlineChat = document.getElementById('inline-chat-textarea')
    for (const init of [
      { key: 's', code: 'KeyS', ctrlKey: true, isComposing: true },
      { key: 'w', code: 'KeyW', ctrlKey: true, isComposing: true },
      { key: 'Tab', code: 'Tab', ctrlKey: true, isComposing: true },
      { key: 's', code: 'KeyS', ctrlKey: true, keyCode: 229 },
      { key: 'Tab', code: 'Tab', ctrlKey: true, shiftKey: true, keyCode: 229 },
    ]) {
      const res = dispatchKeyDown(dom, inlineChat, init)
      assert.equal(res.defaultPrevented, false, 'IME composition must pass through without preventDefault')
      assert.equal(res.stopped, false)
    }
    assert.deepEqual(calls, [], 'IME composition must never trigger save/close/tab actions')
  } finally {
    if (root) await act(() => root.unmount())
    __setActiveForTests(null)
    cleanup()
  }
})

await test('LightweightDocumentEditor registers codeHandlers under code context and CodeEditor guards defaultPrevented', async () => {
  const ldeSrc = fs.readFileSync(
    path.join(rootDir, 'src/lightweight-office/LightweightDocumentEditor.tsx'),
    'utf8',
  )
  assert.match(
    ldeSrc,
    /useOfficeShortcuts\('code',\s*codeHandlers,\s*kind === 'code'\)/,
    'LightweightDocumentEditor must register codeHandlers under code context',
  )
  const codeSrc = fs.readFileSync(
    path.join(rootDir, 'src/lightweight-office/editors/CodeEditor.tsx'),
    'utf8',
  )
  assert.match(
    codeSrc,
    /if \(event\.defaultPrevented \|\| isImeComposing\(event\)\) return/,
    'CodeEditor capture listener must skip already-handled events to avoid double dispatch',
  )
})

console.log(`\n${passed} code-editor non-monaco shortcut tests passed`)
if (process.exitCode) process.exit(1)
