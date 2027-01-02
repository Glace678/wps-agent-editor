/**
 * Targeted unit & structural regression tests for:
 * 1. Central zoom chord dispatch through useGlobalOfficeShortcutListener + invokeDocumentZoomCommand
 *    across unfocused chrome/tabs and inside [data-code-editor-root].
 * 2. Custom zoom overrides (view.zoomIn / view.zoomOut / view.zoomReset) across Excel/PDF/Presentation/Code.
 * 3. IME composition, modal dialog, and shortcut recorder guards on centrally dispatched zoom chords.
 * 4. Explicit handler rejection (Word toolbar input guard returning false) does not fall back to DocumentZoom.
 * 5. CodeEditor context menu Escape/scroll/resize/onDidScrollChange dismissal and Peek chevron removal.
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
  saveChordOverrides,
  useGlobalOfficeShortcutListener,
} from '../src/lib/office-shortcuts/index.ts'
import {
  invokeDocumentZoomCommand,
  registerDefaultDocumentZoomBridge,
  registerDocumentZoomOverride,
} from '../src/components/layout/modules/document-zoom-bridge.ts'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function readSource(relPath) {
  return fs.readFileSync(path.join(rootDir, relPath), 'utf8')
}

function setupDomEnv(html = '<div id="host"></div>') {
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
    localStorage: dom.window.localStorage,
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

await test('routes default and custom zoom chords through invokeDocumentZoomCommand across unfocused chrome and CodeEditor', async () => {
  const { dom, cleanup } = setupDomEnv(`
    <div id="host"></div>
    <button id="tab-btn" type="button">sheet.xlsx</button>
    <div data-code-editor-root><div class="monaco-editor"><textarea id="monaco-input"></textarea></div></div>
  `)
  let root
  const calls = []
  const disposeOverride = registerDocumentZoomOverride({
    zoomIn: () => calls.push('zoomIn'),
    zoomOut: () => calls.push('zoomOut'),
    zoomReset: () => calls.push('zoomReset'),
  })
  try {
    function ListenerHost() {
      useGlobalOfficeShortcutListener(true)
      return null
    }
    root = createRoot(document.getElementById('host'))
    await act(() => root.render(createElement(ListenerHost)))

    const tabBtn = document.getElementById('tab-btn')
    const monacoInput = document.getElementById('monaco-input')

    // Excel / PDF / Presentation / Code handlers route through invokeDocumentZoomCommand
    for (const ctx of ['excel', 'word', 'text']) {
      calls.length = 0
      let nonZoomCalls = 0
      __setActiveForTests(ctx, {
        save: () => { nonZoomCalls += 1 },
        find: () => { nonZoomCalls += 1 },
        zoomIn: () => invokeDocumentZoomCommand('zoomIn'),
        zoomOut: () => invokeDocumentZoomCommand('zoomOut'),
        zoomReset: () => invokeDocumentZoomCommand('zoomReset'),
      })

      // Unfocused tab button: default Ctrl+=, Ctrl+-, Ctrl+0
      let res = dispatchKeyDown(dom, tabBtn, { key: '=', code: 'Equal', ctrlKey: true })
      assert.equal(res.defaultPrevented, true, `${ctx}: unfocused Ctrl+= must preventDefault`)
      res = dispatchKeyDown(dom, tabBtn, { key: '-', code: 'Minus', ctrlKey: true })
      assert.equal(res.defaultPrevented, true, `${ctx}: unfocused Ctrl+- must preventDefault`)
      res = dispatchKeyDown(dom, tabBtn, { key: '0', code: 'Digit0', ctrlKey: true })
      assert.equal(res.defaultPrevented, true, `${ctx}: unfocused Ctrl+0 must preventDefault`)
      assert.deepEqual(calls, ['zoomIn', 'zoomOut', 'zoomReset'], `${ctx}: unfocused default zoom chords`)

      // Inside [data-code-editor-root]: zoom chords resolve, non-zoom Monaco shortcuts stay untouched
      calls.length = 0
      res = dispatchKeyDown(dom, monacoInput, { key: '=', code: 'Equal', ctrlKey: true })
      assert.equal(res.defaultPrevented, true, `${ctx}: CodeEditor Ctrl+= must preventDefault`)
      res = dispatchKeyDown(dom, monacoInput, { key: '-', code: 'Minus', ctrlKey: true })
      assert.equal(res.defaultPrevented, true, `${ctx}: CodeEditor Ctrl+- must preventDefault`)
      res = dispatchKeyDown(dom, monacoInput, { key: '0', code: 'Digit0', ctrlKey: true })
      assert.equal(res.defaultPrevented, true, `${ctx}: CodeEditor Ctrl+0 must preventDefault`)
      assert.deepEqual(calls, ['zoomIn', 'zoomOut', 'zoomReset'], `${ctx}: CodeEditor default zoom chords`)

      const saveRes = dispatchKeyDown(dom, monacoInput, { key: 's', code: 'KeyS', ctrlKey: true })
      const findRes = dispatchKeyDown(dom, monacoInput, { key: 'f', code: 'KeyF', ctrlKey: true })
      assert.equal(saveRes.defaultPrevented, false, `${ctx}: Monaco Ctrl+S must stay untouched`)
      assert.equal(findRes.defaultPrevented, false, `${ctx}: Monaco Ctrl+F must stay untouched`)
      assert.equal(nonZoomCalls, 0, `${ctx}: non-zoom global handlers must not fire inside CodeEditor`)
    }

    // Custom overrides from ShortcutSettingsPanel apply immediately across all contexts
    saveChordOverrides({
      'view.zoomIn': 'Ctrl+Alt+I',
      'view.zoomOut': 'Ctrl+Alt+O',
      'view.zoomReset': 'Ctrl+Alt+R',
    })
    for (const ctx of ['excel', 'word', 'text']) {
      calls.length = 0
      __setActiveForTests(ctx, {
        zoomIn: () => invokeDocumentZoomCommand('zoomIn'),
        zoomOut: () => invokeDocumentZoomCommand('zoomOut'),
        zoomReset: () => invokeDocumentZoomCommand('zoomReset'),
      })

      // Unfocused tab bar with custom chords
      let res = dispatchKeyDown(dom, tabBtn, { key: 'i', code: 'KeyI', ctrlKey: true, altKey: true })
      assert.equal(res.defaultPrevented, true, `${ctx}: custom zoomIn must fire`)
      res = dispatchKeyDown(dom, tabBtn, { key: 'o', code: 'KeyO', ctrlKey: true, altKey: true })
      assert.equal(res.defaultPrevented, true, `${ctx}: custom zoomOut must fire`)
      res = dispatchKeyDown(dom, tabBtn, { key: 'r', code: 'KeyR', ctrlKey: true, altKey: true })
      assert.equal(res.defaultPrevented, true, `${ctx}: custom zoomReset must fire`)
      assert.deepEqual(calls, ['zoomIn', 'zoomOut', 'zoomReset'], `${ctx}: custom overrides on tab bar`)

      // Old hardcoded Ctrl+- and Ctrl+0 must no longer fire after rebinding
      calls.length = 0
      res = dispatchKeyDown(dom, tabBtn, { key: '-', code: 'Minus', ctrlKey: true })
      assert.equal(res.defaultPrevented, false, `${ctx}: old Ctrl+- must not fire after override`)
      res = dispatchKeyDown(dom, tabBtn, { key: '0', code: 'Digit0', ctrlKey: true })
      assert.equal(res.defaultPrevented, false, `${ctx}: old Ctrl+0 must not fire after override`)
      assert.deepEqual(calls, [])

      // Inside [data-code-editor-root] with custom chords
      res = dispatchKeyDown(dom, monacoInput, { key: 'i', code: 'KeyI', ctrlKey: true, altKey: true })
      assert.equal(res.defaultPrevented, true, `${ctx}: custom zoomIn must fire inside CodeEditor`)
      assert.deepEqual(calls, ['zoomIn'])
    }
  } finally {
    saveChordOverrides({})
    disposeOverride()
    if (root) await act(() => root.unmount())
    __setActiveForTests(null)
    cleanup()
  }
})

await test('blocks centrally dispatched zoom chords during IME composition, modal dialogs, and shortcut recording', async () => {
  const { dom, cleanup } = setupDomEnv(`
    <div id="host"></div>
    <button id="tab-btn" type="button">doc</button>
    <div data-code-editor-root><div class="monaco-editor"><textarea id="monaco-input"></textarea></div></div>
    <div data-shortcut-recorder><input id="rec-input" /></div>
  `)
  let root
  const calls = []
  const disposeOverride = registerDocumentZoomOverride({
    zoomIn: () => calls.push('zoomIn'),
    zoomOut: () => calls.push('zoomOut'),
    zoomReset: () => calls.push('zoomReset'),
  })
  try {
    __setActiveForTests('excel', {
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

    const tabBtn = document.getElementById('tab-btn')
    const monacoInput = document.getElementById('monaco-input')
    const recInput = document.getElementById('rec-input')

    // 1. IME composition (isComposing and keyCode 229)
    let res = dispatchKeyDown(dom, tabBtn, { key: '=', code: 'Equal', ctrlKey: true, isComposing: true })
    assert.equal(res.defaultPrevented, false)
    res = dispatchKeyDown(dom, monacoInput, { key: '=', code: 'Equal', ctrlKey: true, keyCode: 229 })
    assert.equal(res.defaultPrevented, false)
    assert.deepEqual(calls, [], 'IME composition must block zoom chords')

    // 2. Shortcut recorder
    res = dispatchKeyDown(dom, recInput, { key: '=', code: 'Equal', ctrlKey: true })
    assert.equal(res.defaultPrevented, false)
    assert.deepEqual(calls, [], 'shortcut recorder must block zoom chords')

    // 3. Open modal dialog ([role="dialog"][aria-modal="true"])
    const modal = document.createElement('section')
    modal.setAttribute('role', 'dialog')
    modal.setAttribute('aria-modal', 'true')
    const modalBtn = document.createElement('button')
    modal.appendChild(modalBtn)
    document.body.appendChild(modal)

    res = dispatchKeyDown(dom, modalBtn, { key: '=', code: 'Equal', ctrlKey: true })
    assert.equal(res.defaultPrevented, false)
    res = dispatchKeyDown(dom, tabBtn, { key: '-', code: 'Minus', ctrlKey: true })
    assert.equal(res.defaultPrevented, false)
    res = dispatchKeyDown(dom, monacoInput, { key: '0', code: 'Digit0', ctrlKey: true })
    assert.equal(res.defaultPrevented, false)
    assert.deepEqual(calls, [], 'open modal dialog must block zoom chords everywhere')

    modal.remove()
    res = dispatchKeyDown(dom, tabBtn, { key: '=', code: 'Equal', ctrlKey: true })
    assert.equal(res.defaultPrevented, true)
    assert.deepEqual(calls, ['zoomIn'], 'zoom resumes after modal dialog closes')
  } finally {
    disposeOverride()
    if (root) await act(() => root.unmount())
    __setActiveForTests(null)
    cleanup()
  }
})

await test('does not fall back to DocumentZoom when a registered zoom handler explicitly returns false', async () => {
  const { dom, cleanup } = setupDomEnv('<div id="host"></div><input id="word-toolbar-input" />')
  let root
  const defaultCalls = []
  const disposeDefault = registerDefaultDocumentZoomBridge({
    zoomIn: () => defaultCalls.push('default-zoomIn'),
    zoomOut: () => defaultCalls.push('default-zoomOut'),
    zoomReset: () => defaultCalls.push('default-zoomReset'),
  })
  try {
    let wordRejected = 0
    __setActiveForTests('word', {
      zoomIn: () => {
        wordRejected += 1
        return false
      },
    })
    function ListenerHost() {
      useGlobalOfficeShortcutListener(true)
      return null
    }
    root = createRoot(document.getElementById('host'))
    await act(() => root.render(createElement(ListenerHost)))

    const input = document.getElementById('word-toolbar-input')
    const res = dispatchKeyDown(dom, input, { key: '=', code: 'Equal', ctrlKey: true })
    assert.equal(wordRejected, 1)
    assert.equal(res.defaultPrevented, false)
    assert.deepEqual(defaultCalls, [], 'explicit false from Word zoom handler must not fall back to defaultZoomBridge')
  } finally {
    disposeDefault()
    if (root) await act(() => root.unmount())
    __setActiveForTests(null)
    cleanup()
  }
})

await test('structural contracts: duplicate hardcoded zoom keydown removed, Ctrl+Wheel preserved, CodeEditor menu fixed', async () => {
  const excelSrc = readSource('src/lightweight-office/editors/use-excel-viewport-layout.tsx')
  assert.ok(!excelSrc.includes('handleNativeZoomKeyDown'), 'Excel must remove duplicate handleNativeZoomKeyDown')
  assert.match(excelSrc, /handleNativeZoomWheel/, 'Excel must preserve Ctrl+Wheel zoom handler')
  assert.match(excelSrc, /registerDocumentZoomOverride\(/, 'Excel must keep registerDocumentZoomOverride')

  const codeSrc = readSource('src/lightweight-office/editors/CodeEditor.tsx')
  assert.ok(!/event\.code === 'NumpadAdd'/.test(codeSrc), 'CodeEditor must remove duplicate keyboard zoom listener')
  assert.match(codeSrc, /registerDocumentZoomOverride\(/, 'CodeEditor must keep registerDocumentZoomOverride')
  assert.match(codeSrc, /window\.addEventListener\('keydown',\s*closeOnKeyDown,\s*true\)/, 'CodeEditor context menu must listen for Escape keydown')
  assert.match(codeSrc, /window\.addEventListener\('scroll',\s*closeOnScroll,\s*true\)/, 'CodeEditor context menu must listen for scroll')
  assert.match(codeSrc, /window\.addEventListener\('resize',\s*closeImmediately\)/, 'CodeEditor context menu must listen for resize')
  assert.match(codeSrc, /editorRef\.current\?\.onDidScrollChange\(/, 'CodeEditor context menu must listen for Monaco scroll')
  assert.ok(!/command:\s*'peek'[^}]*arrow:\s*true/.test(codeSrc), 'CodeEditor peek item must not set arrow: true')

  const pdfSrc = readSource('src/lightweight-office/editors/use-pdf-shortcuts.ts')
  assert.ok(!/\bisZoomInKey\b|\bisZoomOutKey\b|\bisZoomResetKey\b/.test(pdfSrc), 'use-pdf-shortcuts must remove hardcoded zoom key checks')
  assert.match(pdfSrc, /element\.addEventListener\('wheel',\s*onWheel/, 'use-pdf-shortcuts must preserve Ctrl+Wheel zoom')

  const docZoomSrc = readSource('src/components/layout/modules/DocumentZoom.tsx')
  assert.ok(!/window\.addEventListener\('keydown'/.test(docZoomSrc), 'DocumentZoom must remove duplicate window keydown listener')
  assert.match(docZoomSrc, /el\.addEventListener\('wheel',\s*onWheel/, 'DocumentZoom must preserve Ctrl+Wheel zoom')

  const docShortcutsSrc = readSource('src/lightweight-office/document-shortcuts.tsx')
  assert.match(docShortcutsSrc, /invokeDocumentZoomCommand\('zoomIn'\)/, 'useBinaryDocShortcuts must route zoomIn via invokeDocumentZoomCommand')
  assert.match(docShortcutsSrc, /invokeDocumentZoomCommand\('zoomOut'\)/, 'useBinaryDocShortcuts must route zoomOut via invokeDocumentZoomCommand')
  assert.match(docShortcutsSrc, /invokeDocumentZoomCommand\('zoomReset'\)/, 'useBinaryDocShortcuts must route zoomReset via invokeDocumentZoomCommand')

  const ldeSrc = readSource('src/lightweight-office/LightweightDocumentEditor.tsx')
  assert.match(ldeSrc, /zoomIn:\s*\(\)\s*=>\s*invokeDocumentZoomCommand\('zoomIn'\)/, 'codeHandlers must register zoomIn')
  assert.match(ldeSrc, /zoomOut:\s*\(\)\s*=>\s*invokeDocumentZoomCommand\('zoomOut'\)/, 'codeHandlers must register zoomOut')
  assert.match(ldeSrc, /zoomReset:\s*\(\)\s*=>\s*invokeDocumentZoomCommand\('zoomReset'\)/, 'codeHandlers must register zoomReset')
})

console.log(`\n${passed} centralized zoom shortcut tests passed`)
if (process.exitCode) process.exit(1)
