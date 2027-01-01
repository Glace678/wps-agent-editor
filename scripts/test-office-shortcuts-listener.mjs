/**
 * Regression tests for useGlobalOfficeShortcutListener and useOfficeShortcuts:
 * - Zero target.closest DOM walks on IME composition and pure modifier keys
 * - Single resolveActionFromEvent catalog scan in editable inputs outside [data-notepad-surface]
 * - Zero re-registration when useOfficeShortcuts receives a fresh handlers object
 */
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import {
  OFFICE_SHORTCUT_CATALOG,
  __setActiveForTests,
  getActiveShortcutContext,
  initChordOverridesFromStorage,
  invokeOfficeAction,
  runWithoutGlobalOfficeShortcuts,
  saveChordOverrides,
  useGlobalOfficeShortcutListener,
  useOfficeShortcuts,
} from '../src/lib/office-shortcuts/index.ts'

function setupDomEnv(html = '<div id="root"></div>') {
  const dom = new JSDOM(html, { url: 'http://localhost/' })
  const globals = {
    window: dom.window,
    document: dom.window.document,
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

function countCatalogScans(fn) {
  let scans = 0
  const originalIterator = OFFICE_SHORTCUT_CATALOG[Symbol.iterator]
  OFFICE_SHORTCUT_CATALOG[Symbol.iterator] = function () {
    scans += 1
    return originalIterator.call(this)
  }
  try {
    fn()
  } finally {
    OFFICE_SHORTCUT_CATALOG[Symbol.iterator] = originalIterator
  }
  return scans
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

await test('skips target.closest DOM walks on IME composition and pure modifier keys', async () => {
  const { dom, cleanup } = setupDomEnv('<div id="host"></div><input id="field" />')
  let root
  try {
    function ListenerHost() {
      useGlobalOfficeShortcutListener(true)
      return null
    }
    root = createRoot(document.getElementById('host'))
    await act(() => root.render(createElement(ListenerHost)))

    const input = document.getElementById('field')
    let closestCalls = 0
    const origClosest = input.closest.bind(input)
    input.closest = (selector) => {
      closestCalls += 1
      return origClosest(selector)
    }

    dispatchKeyDown(dom, input, { key: 'a', isComposing: true })
    assert.equal(closestCalls, 0, 'isComposing must skip target.closest')

    dispatchKeyDown(dom, input, { key: 'Process', keyCode: 229 })
    assert.equal(closestCalls, 0, 'keyCode 229 must skip target.closest')

    for (const modifier of ['Control', 'Shift', 'Alt', 'Meta']) {
      dispatchKeyDown(dom, input, { key: modifier })
    }
    assert.equal(closestCalls, 0, 'pure modifier keys must skip target.closest')
  } finally {
    if (root) await act(() => root.unmount())
    __setActiveForTests(null)
    cleanup()
  }
})

await test('still suppresses shortcuts inside recorder, code editor, and terminal surfaces', async () => {
  const { dom, cleanup } = setupDomEnv(`
    <div id="host"></div>
    <div data-shortcut-recorder><input id="rec" /></div>
    <div data-code-editor-root><textarea id="code"></textarea></div>
    <div data-testid="terminal-view"><div class="xterm"><textarea id="term"></textarea></div></div>
  `)
  let root
  try {
    let saves = 0
    __setActiveForTests('text', { save: () => { saves += 1 } })
    function ListenerHost() {
      useGlobalOfficeShortcutListener(true)
      return null
    }
    root = createRoot(document.getElementById('host'))
    await act(() => root.render(createElement(ListenerHost)))

    for (const id of ['rec', 'code', 'term']) {
      const target = document.getElementById(id)
      const res = dispatchKeyDown(dom, target, { key: 's', ctrlKey: true })
      assert.equal(res.defaultPrevented, false, `${id} should not preventDefault`)
      assert.equal(res.stopped, false, `${id} should not stopPropagation`)
    }
    assert.equal(saves, 0, 'suppressed surfaces must not invoke global save handler')
  } finally {
    if (root) await act(() => root.unmount())
    __setActiveForTests(null)
    cleanup()
  }
})

await test('scans shortcut catalog at most once for plain chars, native chords, and non-native shortcuts in editable inputs', async () => {
  const { dom, cleanup } = setupDomEnv(`
    <div id="host"></div>
    <input id="plain-input" />
    <div data-notepad-surface><textarea id="notepad-input"></textarea></div>
  `)
  let root
  try {
    const calls = []
    __setActiveForTests('word', {
      save: () => { calls.push('save') },
      bold: () => { calls.push('bold') },
      print: () => false,
    })
    function ListenerHost() {
      useGlobalOfficeShortcutListener(true)
      return null
    }
    root = createRoot(document.getElementById('host'))
    await act(() => root.render(createElement(ListenerHost)))

    const input = document.getElementById('plain-input')

    // 1. Plain character: resolves to null via compiled index -> zero linear catalog scans
    let res
    const plainScans = countCatalogScans(() => {
      res = dispatchKeyDown(dom, input, { key: 'a' })
    })
    assert.equal(plainScans, 0, 'plain character in editable input must not linearly scan catalog')
    assert.equal(res.defaultPrevented, false)
    assert.equal(res.stopped, false)
    assert.deepEqual(calls, [])

    // 2. Native editing chord (Ctrl+B is in NATIVE_INPUT_ACTIONS): zero linear scans, yields to input
    const nativeScans = countCatalogScans(() => {
      res = dispatchKeyDown(dom, input, { key: 'b', ctrlKey: true })
    })
    assert.equal(nativeScans, 0, 'native chord in editable input must not linearly scan catalog')
    assert.equal(res.defaultPrevented, false)
    assert.equal(res.stopped, false)
    assert.deepEqual(calls, [])

    // 3. Non-native shortcut (Ctrl+S): zero linear scans, invokes handler directly and prevents default
    const saveScans = countCatalogScans(() => {
      res = dispatchKeyDown(dom, input, { key: 's', ctrlKey: true })
    })
    assert.equal(saveScans, 0, 'non-native shortcut in editable input must not linearly scan catalog')
    assert.equal(res.defaultPrevented, true)
    assert.equal(res.stopped, true)
    assert.deepEqual(calls, ['save'])

    // 4. Non-native shortcut returning false (Ctrl+P): zero linear scans, does not prevent default
    const unhandledScans = countCatalogScans(() => {
      res = dispatchKeyDown(dom, input, { key: 'p', ctrlKey: true })
    })
    assert.equal(unhandledScans, 0, 'unhandled non-native shortcut must not linearly scan catalog')
    assert.equal(res.defaultPrevented, false)
    assert.equal(res.stopped, false)

    // 5. Editable input inside [data-notepad-surface] still routes through dispatchOfficeShortcut with zero linear scans
    const notepadInput = document.getElementById('notepad-input')
    const notepadScans = countCatalogScans(() => {
      res = dispatchKeyDown(dom, notepadInput, { key: 'b', ctrlKey: true })
    })
    assert.equal(notepadScans, 0, 'notepad surface must not linearly scan catalog')
    assert.equal(res.defaultPrevented, true)
    assert.equal(res.stopped, true)
    assert.deepEqual(calls, ['save', 'bold'])
  } finally {
    if (root) await act(() => root.unmount())
    __setActiveForTests(null)
    cleanup()
  }
})

await test('useOfficeShortcuts does not re-register on fresh handlers object while invoking latest handler', async () => {
  const { cleanup } = setupDomEnv('<div id="host"></div>')
  let root
  try {
    function Surface({ context, handlers, enabled = true }) {
      useOfficeShortcuts(context, handlers, enabled)
      return null
    }
    function Pair({ handlersA, showB, handlersB }) {
      return createElement(
        'div',
        null,
        createElement(Surface, { context: 'word', handlers: handlersA, enabled: true }),
        showB ? createElement(Surface, { context: 'text', handlers: handlersB, enabled: true }) : null,
      )
    }

    root = createRoot(document.getElementById('host'))
    const calls = []
    const handlersA1 = { save: () => { calls.push('A1') } }
    const handlersB1 = { save: () => { calls.push('B1') } }

    await act(() => root.render(createElement(Pair, { handlersA: handlersA1, showB: true, handlersB: handlersB1 })))
    assert.equal(getActiveShortcutContext(), 'text', 'Surface B mounted second should be active')

    // Re-render Surface A with a brand new handlers object reference.
    // If useOfficeShortcuts re-registered, Surface A would jump to the top of the stack
    // and flip getActiveShortcutContext() from 'text' to 'word'.
    const handlersA2 = { save: () => { calls.push('A2') } }
    await act(() => root.render(createElement(Pair, { handlersA: handlersA2, showB: true, handlersB: handlersB1 })))
    assert.equal(
      getActiveShortcutContext(),
      'text',
      'fresh handlers object on Surface A must not re-register or reorder the stack',
    )
    assert.equal(invokeOfficeAction('save'), true)
    assert.deepEqual(calls, ['B1'])

    // Unmount Surface B so Surface A becomes active again; it must invoke the latest A2 handler.
    await act(() => root.render(createElement(Pair, { handlersA: handlersA2, showB: false, handlersB: handlersB1 })))
    assert.equal(getActiveShortcutContext(), 'word')
    assert.equal(invokeOfficeAction('save'), true)
    assert.deepEqual(calls, ['B1', 'A2'])

    // Updating handlers to remove 'save' must take effect immediately without re-registering.
    await act(() => root.render(createElement(Pair, { handlersA: {}, showB: false, handlersB: handlersB1 })))
    assert.equal(invokeOfficeAction('save'), false)
  } finally {
    if (root) await act(() => root.unmount())
    __setActiveForTests(null)
    cleanup()
  }
})

await test('dispatches Word formatting shortcuts and custom overrides inside ProseMirror contentEditable', async () => {
  const { dom, cleanup } = setupDomEnv(`
    <div id="host"></div>
    <div class="ProseMirror" contenteditable="true"><p id="pm-text">Hello</p></div>
    <input id="find-input" />
  `)
  let root
  try {
    const pmText = document.getElementById('pm-text')
    // jsdom does not inherit isContentEditable from ancestor automatically
    Object.defineProperty(pmText, 'isContentEditable', { configurable: true, value: true })

    const calls = []
    __setActiveForTests('word', {
      hyperlink: () => { calls.push('hyperlink') },
      clearFormat: () => { calls.push('clearFormat') },
      alignCenter: () => { calls.push('alignCenter') },
      bold: () => { calls.push('bold') },
      find: () => { calls.push('find') },
    })

    function ListenerHost() {
      useGlobalOfficeShortcutListener(true)
      return null
    }
    root = createRoot(document.getElementById('host'))
    await act(() => root.render(createElement(ListenerHost)))

    // Default Word formatting chords fire inside ProseMirror
    let res = dispatchKeyDown(dom, pmText, { key: 'k', ctrlKey: true })
    assert.equal(res.defaultPrevented, true)
    assert.deepEqual(calls, ['hyperlink'])

    res = dispatchKeyDown(dom, pmText, { key: ' ', ctrlKey: true, shiftKey: true })
    assert.equal(res.defaultPrevented, true)
    assert.deepEqual(calls, ['hyperlink', 'clearFormat'])

    // Custom override fires inside ProseMirror
    saveChordOverrides({ 'format.alignCenter': 'Ctrl+Alt+E' })
    res = dispatchKeyDown(dom, pmText, { key: 'e', ctrlKey: true, altKey: true })
    assert.equal(res.defaultPrevented, true)
    assert.deepEqual(calls, ['hyperlink', 'clearFormat', 'alignCenter'])

    // Native <input> still protects NATIVE_INPUT_ACTIONS (even with custom override)
    const findInput = document.getElementById('find-input')
    res = dispatchKeyDown(dom, findInput, { key: 'e', ctrlKey: true, altKey: true })
    assert.equal(res.defaultPrevented, false)
    assert.deepEqual(calls, ['hyperlink', 'clearFormat', 'alignCenter'])

    // runWithoutGlobalOfficeShortcuts lets synthetic events bypass the global listener
    runWithoutGlobalOfficeShortcuts(() => {
      res = dispatchKeyDown(dom, pmText, { key: 'f', ctrlKey: true })
    })
    assert.equal(res.defaultPrevented, false)
    assert.deepEqual(calls, ['hyperlink', 'clearFormat', 'alignCenter'])
  } finally {
    saveChordOverrides({})
    if (root) await act(() => root.unmount())
    __setActiveForTests(null)
    cleanup()
  }
})

await test('ignores Ctrl+W, Ctrl+S, Ctrl+P, and Ctrl+N while an aria-modal dialog is open (focus inside or outside), and resumes after closing', async () => {
  const { dom, cleanup } = setupDomEnv(`
    <div id="host"></div>
    <div class="ProseMirror" contenteditable="true"><p id="editor">Doc</p></div>
    <button id="outside" type="button">Outside</button>
    <div id="modal" role="dialog" aria-modal="true" tabindex="-1">
      <input id="modal-input" />
    </div>
  `)
  let root
  try {
    const editor = document.getElementById('editor')
    Object.defineProperty(editor, 'isContentEditable', { configurable: true, value: true })

    const calls = []
    __setActiveForTests('word', {
      close: () => { calls.push('close') },
      save: () => { calls.push('save') },
      print: () => { calls.push('print') },
      new: () => { calls.push('new') },
    })

    function ListenerHost() {
      useGlobalOfficeShortcutListener(true)
      return null
    }
    root = createRoot(document.getElementById('host'))
    await act(() => root.render(createElement(ListenerHost)))

    const modal = document.getElementById('modal')
    const modalInput = document.getElementById('modal-input')
    const outside = document.getElementById('outside')

    // 1. IME and pure modifier keys must exit before querying the DOM for open modals
    let querySelectorCalls = 0
    const origQuerySelector = document.querySelector.bind(document)
    document.querySelector = (selector) => {
      querySelectorCalls += 1
      return origQuerySelector(selector)
    }
    try {
      dispatchKeyDown(dom, modalInput, { key: 's', ctrlKey: true, isComposing: true })
      dispatchKeyDown(dom, modalInput, { key: 'Control' })
      assert.equal(querySelectorCalls, 0, 'IME and pure modifier keys must not query document for modals')
    } finally {
      document.querySelector = origQuerySelector
    }

    // 2. While aria-modal="true" dialog is mounted, Ctrl+W/S/P/N are ignored regardless of target/focus
    const targets = [modalInput, outside, editor, document.body]
    for (const target of targets) {
      for (const key of ['w', 's', 'p', 'n']) {
        const res = dispatchKeyDown(dom, target, { key, ctrlKey: true })
        assert.equal(res.defaultPrevented, false, `Ctrl+${key.toUpperCase()} on ${target.id || target.tagName} must not preventDefault while modal is open`)
        assert.equal(res.stopped, false, `Ctrl+${key.toUpperCase()} on ${target.id || target.tagName} must not stopPropagation while modal is open`)
      }
    }
    // Escape inside modal must also pass through untouched
    const escRes = dispatchKeyDown(dom, modalInput, { key: 'Escape' })
    assert.equal(escRes.defaultPrevented, false)
    assert.equal(escRes.stopped, false)
    assert.deepEqual(calls, [], 'no global Office shortcuts may fire while modal is open')

    // 3. Removing the modal resumes shortcuts immediately (even if a non-modal dialog is present)
    modal.remove()
    const nonModal = document.createElement('div')
    nonModal.setAttribute('role', 'dialog')
    nonModal.setAttribute('aria-modal', 'false')
    document.body.appendChild(nonModal)

    for (const [key, expected] of [['w', 'close'], ['s', 'save'], ['p', 'print'], ['n', 'new']]) {
      const res = dispatchKeyDown(dom, outside, { key, ctrlKey: true })
      assert.equal(res.defaultPrevented, true, `Ctrl+${key.toUpperCase()} should resume after modal closes`)
      assert.equal(res.stopped, true)
      assert.equal(calls[calls.length - 1], expected)
    }
    assert.deepEqual(calls, ['close', 'save', 'print', 'new'])
  } finally {
    if (root) await act(() => root.unmount())
    __setActiveForTests(null)
    cleanup()
  }
})

await test('invalidates compiled index on saveChordOverrides and cross-window storage events, including bare-key fast path', async () => {
  const { dom, cleanup } = setupDomEnv('<div id="host"></div><div id="surface"></div><input id="chat-input" />')
  const origLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: dom.window.localStorage })
  let root
  try {
    initChordOverridesFromStorage()
    const calls = []
    __setActiveForTests('word', {
      save: () => { calls.push('save') },
      zoomIn: () => { calls.push('zoomIn') },
      zoomOut: () => { calls.push('zoomOut') },
      zoomReset: () => { calls.push('zoomReset') },
      redo: () => { calls.push('redo') },
      undo: () => { calls.push('undo') },
      help: () => { calls.push('help') },
    })
    function ListenerHost() { useGlobalOfficeShortcutListener(true); return null }
    root = createRoot(document.getElementById('host'))
    await act(() => root.render(createElement(ListenerHost)))

    const surface = document.getElementById('surface')
    const chatInput = document.getElementById('chat-input')
    assert.equal(dispatchKeyDown(dom, surface, { key: '+', ctrlKey: true, shiftKey: true, code: 'Equal' }).defaultPrevented, true)
    assert.equal(dispatchKeyDown(dom, surface, { key: '+', ctrlKey: true, code: 'NumpadAdd' }).defaultPrevented, true)
    assert.equal(dispatchKeyDown(dom, surface, { key: '-', ctrlKey: true, code: 'NumpadSubtract' }).defaultPrevented, true)
    assert.equal(dispatchKeyDown(dom, surface, { key: '0', ctrlKey: true, code: 'Numpad0' }).defaultPrevented, true)
    assert.equal(dispatchKeyDown(dom, surface, { key: 'Z', ctrlKey: true, shiftKey: true }).defaultPrevented, true)
    assert.deepEqual(calls, ['zoomIn', 'zoomIn', 'zoomOut', 'zoomReset', 'redo'])

    saveChordOverrides({ 'file.save': 'F2' })
    assert.equal(dispatchKeyDown(dom, surface, { key: 's', ctrlKey: true }).defaultPrevented, false)
    assert.equal(dispatchKeyDown(dom, surface, { key: 'F2' }).defaultPrevented, true)

    dom.window.localStorage.setItem('office-shortcut-overrides', JSON.stringify({ 'file.save': 'Escape' }))
    dom.window.dispatchEvent(new dom.window.StorageEvent('storage', { key: 'office-shortcut-overrides' }))
    assert.equal(dispatchKeyDown(dom, surface, { key: 'F2' }).defaultPrevented, false)
    assert.equal(dispatchKeyDown(dom, surface, { key: 'Escape' }).defaultPrevented, true)

    saveChordOverrides({
      'file.saveAs.f12': 'Ctrl+Alt+F12',
      'edit.delete': 'Ctrl+Alt+Delete',
      'edit.findNext': 'Ctrl+Alt+F3',
      'insert.timeDate': 'Ctrl+Alt+F5',
      'help.help': 'Ctrl+Alt+F1',
    })
    let closestCalls = 0
    const origClosest = chatInput.closest.bind(chatInput)
    chatInput.closest = (selector) => { closestCalls += 1; return origClosest(selector) }
    assert.equal(dispatchKeyDown(dom, chatInput, { key: 'a' }).defaultPrevented, false)
    assert.equal(closestCalls, 0)
  } finally {
    saveChordOverrides({})
    if (origLocalStorage) Object.defineProperty(globalThis, 'localStorage', origLocalStorage)
    else delete globalThis.localStorage
    if (root) await act(() => root.unmount())
    __setActiveForTests(null)
    cleanup()
  }
})

await test('exempts Excel .luckysheet-cell-input for pasteTextOnly in selection mode while preserving edit-mode, formula-bar, and native shortcut pass-through', async () => {
  const { dom, cleanup } = setupDomEnv(`
    <div id="host"></div>
    <div class="luckysheet-cell-input" id="excel-cell-input" contenteditable="true"><span id="excel-cell-inner">A1</span></div>
    <div id="luckysheet-functionbox-cell" contenteditable="true">Formula</div>
    <input id="external-input" />
    <div id="external-editable" contenteditable="true">Chat</div>
  `)
  let root
  try {
    const cellInput = document.getElementById('excel-cell-input')
    const cellInner = document.getElementById('excel-cell-inner')
    const formulaBar = document.getElementById('luckysheet-functionbox-cell')
    const externalInput = document.getElementById('external-input')
    const externalEditable = document.getElementById('external-editable')
    for (const el of [cellInput, cellInner, formulaBar, externalEditable]) {
      Object.defineProperty(el, 'isContentEditable', { configurable: true, value: true })
    }

    let isEditingCell = false
    const calls = []
    __setActiveForTests('excel', {
      pasteTextOnly: () => {
        calls.push(isEditingCell ? 'pasteTextOnly:editing' : 'pasteTextOnly:selection')
        if (isEditingCell) {
          return false
        }
        return Promise.resolve()
      },
      copy: (invocation) => {
        calls.push(`copy:${invocation?.source ?? 'none'}`)
        return invocation?.source === 'menu'
      },
      paste: (invocation) => {
        calls.push(`paste:${invocation?.source ?? 'none'}`)
        return invocation?.source === 'menu'
      },
      undo: (invocation) => {
        calls.push(`undo:${invocation?.source ?? 'none'}`)
        return invocation?.source === 'menu'
      },
    })

    function ListenerHost() {
      useGlobalOfficeShortcutListener(true)
      return null
    }
    root = createRoot(document.getElementById('host'))
    await act(() => root.render(createElement(ListenerHost)))

    // 1. Selection mode on .luckysheet-cell-input: Ctrl+Shift+V invokes pasteTextOnly and intercepts
    let res = dispatchKeyDown(dom, cellInput, { key: 'V', ctrlKey: true, shiftKey: true })
    assert.equal(res.defaultPrevented, true, 'selection mode Ctrl+Shift+V should preventDefault')
    assert.equal(res.stopped, true, 'selection mode Ctrl+Shift+V should stopPropagation')
    assert.deepEqual(calls, ['pasteTextOnly:selection'])

    // Descendant inside .luckysheet-cell-input also matches
    res = dispatchKeyDown(dom, cellInner, { key: 'V', ctrlKey: true, shiftKey: true })
    assert.equal(res.defaultPrevented, true, 'descendant in .luckysheet-cell-input should preventDefault')
    assert.equal(res.stopped, true, 'descendant in .luckysheet-cell-input should stopPropagation')
    assert.deepEqual(calls, ['pasteTextOnly:selection', 'pasteTextOnly:selection'])

    // 2. Cell editing mode (pasteTextOnly returns false): Ctrl+Shift+V yields to browser native paste
    isEditingCell = true
    res = dispatchKeyDown(dom, cellInput, { key: 'V', ctrlKey: true, shiftKey: true })
    assert.equal(res.defaultPrevented, false, 'editing mode Ctrl+Shift+V must not preventDefault')
    assert.equal(res.stopped, false, 'editing mode Ctrl+Shift+V must not stopPropagation')
    assert.deepEqual(calls, ['pasteTextOnly:selection', 'pasteTextOnly:selection', 'pasteTextOnly:editing'])

    // 3. Formula bar, external <input>, and external contentEditable bypass handler completely
    isEditingCell = false
    for (const target of [formulaBar, externalInput, externalEditable]) {
      res = dispatchKeyDown(dom, target, { key: 'V', ctrlKey: true, shiftKey: true })
      assert.equal(res.defaultPrevented, false, `${target.id} must not preventDefault on Ctrl+Shift+V`)
      assert.equal(res.stopped, false, `${target.id} must not stopPropagation on Ctrl+Shift+V`)
    }
    assert.equal(calls.length, 3, 'formula bar and external editables must not invoke pasteTextOnly')

    // 4. Ctrl+C / Ctrl+V / Ctrl+Z on .luckysheet-cell-input returning false do not preventDefault
    for (const [key, expected] of [['c', 'copy:keyboard'], ['v', 'paste:keyboard'], ['z', 'undo:keyboard']]) {
      res = dispatchKeyDown(dom, cellInput, { key, ctrlKey: true })
      assert.equal(res.defaultPrevented, false, `Ctrl+${key.toUpperCase()} returning false must not preventDefault`)
      assert.equal(res.stopped, false, `Ctrl+${key.toUpperCase()} returning false must not stopPropagation`)
      assert.equal(calls[calls.length - 1], expected)
    }
  } finally {
    if (root) await act(() => root.unmount())
    __setActiveForTests(null)
    cleanup()
  }
})

console.log(`\n${passed} office-shortcuts listener tests passed`)
if (process.exitCode) process.exit(1)
