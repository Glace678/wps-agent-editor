/**
 * Cross-platform (macOS vs Windows/Linux) regression tests for unified primary
 * modifier shortcut handling across all 4 editors:
 *   1. Excel (`resolveExcelShortcutCommand`, including `Alt+=` vs `Ctrl+Alt+=`)
 *   2. PDF (`usePdfEditShortcuts` & `usePdfViewShortcuts`, including `Ctrl/Cmd+Shift+Alt+R`)
 *   3. Word (`WordEditor.tsx` undo/redo listener guard)
 *   4. CodeEditor (`useGlobalOfficeShortcutListener` + `chordOverrides`, IME, modal guards)
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { act, createElement, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import {
  __setActiveForTests,
  primaryModifierMatches,
  saveChordOverrides,
  useGlobalOfficeShortcutListener,
} from '../src/lib/office-shortcuts/index'
import {
  resolveExcelShortcutCommand,
  type ExcelShortcutKeyEventLike,
} from '../src/lightweight-office/utils/excel-shortcut-dispatch'
import {
  usePdfEditShortcuts,
  usePdfViewShortcuts,
} from '../src/lightweight-office/editors/use-pdf-shortcuts'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function makeExcelEvent(partial: Partial<ExcelShortcutKeyEventLike>): ExcelShortcutKeyEventLike {
  return {
    key: '',
    code: '',
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    ...partial,
  }
}

function setupDomEnv(html: string, platform: 'mac' | 'win') {
  const dom = new JSDOM(html, { url: 'http://localhost/' })
  const mockNavigator = platform === 'mac'
    ? { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }
    : { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }

  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: mockNavigator,
    localStorage: dom.window.localStorage,
    Node: dom.window.Node,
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
    return [key, descriptor] as const
  })

  return {
    dom,
    cleanup() {
      for (const [key, descriptor] of originals) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else delete (globalThis as Record<string, unknown>)[key]
      }
      dom.window.close()
    },
  }
}

function dispatchKeyDown(
  dom: InstanceType<typeof JSDOM>,
  target: EventTarget,
  init: KeyboardEventInit & { keyCode?: number },
) {
  const event = new dom.window.KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    ...init,
  })
  if (typeof init.keyCode === 'number') {
    Object.defineProperty(event, 'keyCode', { value: init.keyCode })
  }
  let stopped = false
  const origStop = event.stopPropagation.bind(event)
  event.stopPropagation = () => {
    stopped = true
    origStop()
  }
  target.dispatchEvent(event)
  return { event, defaultPrevented: event.defaultPrevented, stopped }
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
  // 1. Excel: resolveExcelShortcutCommand across macOS and Windows
  await test('Excel resolveExcelShortcutCommand releases macOS physical Control and keeps Alt+= / Ctrl+Alt+= boundaries', () => {
  const primaryChords: Array<[Partial<ExcelShortcutKeyEventLike>, string]> = [
    [{ key: 'i', code: 'KeyI' }, 'italic'],
    [{ key: 'u', code: 'KeyU' }, 'underline'],
    [{ key: '5', code: 'Digit5' }, 'strike-through'],
    [{ key: 'k', code: 'KeyK' }, 'link'],
    [{ key: '$', code: 'Digit4', shiftKey: true }, 'currency-format'],
    [{ key: '%', code: 'Digit5', shiftKey: true }, 'percentage-format'],
    [{ key: '&', code: 'Digit7', shiftKey: true }, 'border-all'],
    [{ key: 'L', code: 'KeyL', shiftKey: true }, 'filter'],
  ]

  for (const [chord, expected] of primaryChords) {
    // macOS: Command matches, physical Control and Ctrl+Cmd are rejected
    assert.equal(resolveExcelShortcutCommand(makeExcelEvent({ ...chord, metaKey: true }), true), expected)
    assert.equal(resolveExcelShortcutCommand(makeExcelEvent({ ...chord, ctrlKey: true }), true), null)
    assert.equal(resolveExcelShortcutCommand(makeExcelEvent({ ...chord, ctrlKey: true, metaKey: true }), true), null)

    // Windows/Linux: Ctrl matches, Meta and Ctrl+Meta are rejected
    assert.equal(resolveExcelShortcutCommand(makeExcelEvent({ ...chord, ctrlKey: true }), false), expected)
    assert.equal(resolveExcelShortcutCommand(makeExcelEvent({ ...chord, metaKey: true }), false), null)
    assert.equal(resolveExcelShortcutCommand(makeExcelEvent({ ...chord, ctrlKey: true, metaKey: true }), false), null)
  }

  // Alt+= (AutoSum) and Shift+F2 (comment) work on both platforms, while Ctrl/Cmd+Alt+= and Ctrl/Cmd+Shift+F2 return null
  for (const isMac of [true, false]) {
    assert.equal(resolveExcelShortcutCommand(makeExcelEvent({ key: '=', code: 'Equal', altKey: true }), isMac), 'formula-sum')
    assert.equal(resolveExcelShortcutCommand(makeExcelEvent({ key: '=', code: 'Equal', altKey: true, ctrlKey: true }), isMac), null)
    assert.equal(resolveExcelShortcutCommand(makeExcelEvent({ key: '=', code: 'Equal', altKey: true, metaKey: true }), isMac), null)

    assert.equal(resolveExcelShortcutCommand(makeExcelEvent({ key: 'F2', code: 'F2', shiftKey: true }), isMac), 'comment')
    assert.equal(resolveExcelShortcutCommand(makeExcelEvent({ key: 'F2', code: 'F2', shiftKey: true, ctrlKey: true }), isMac), null)
    assert.equal(resolveExcelShortcutCommand(makeExcelEvent({ key: 'F2', code: 'F2', shiftKey: true, metaKey: true }), isMac), null)
  }
})

// 2. PDF: usePdfEditShortcuts & usePdfViewShortcuts on macOS and Windows
for (const platform of ['mac', 'win'] as const) {
  await test(`PDF edit & view shortcuts enforce primary modifier on ${platform} and preserve Shift+Alt+R rotation`, async () => {
    const { dom, cleanup } = setupDomEnv(
      `
        <div id="host"></div>
        <div id="pdf-root">
          <div id="pdf-canvas" tabindex="0"></div>
          <div id="annot-box" class="pdf-annot-text" contenteditable="true">Hello</div>
        </div>
      `,
      platform,
    )
    let root: ReturnType<typeof createRoot> | null = null
    try {
      const calls: string[] = []
      const pdfRootEl = document.getElementById('pdf-root') as HTMLDivElement
      const pdfCanvas = document.getElementById('pdf-canvas') as HTMLDivElement
      const annotBox = document.getElementById('annot-box') as HTMLDivElement
      Object.defineProperty(annotBox, 'isContentEditable', { configurable: true, value: true })

      function PdfHarness() {
        const rootRef = useRef<HTMLDivElement>(pdfRootEl)
        rootRef.current = pdfRootEl
        usePdfEditShortcuts({
          rootRef,
          enabled: () => true,
          historyEnabled: () => true,
          hasSelection: () => false,
          clearSelection: () => { calls.push('clearSelection') },
          removeSelectedAnnotation: () => { calls.push('remove') },
          toggleBold: () => { calls.push('bold') },
          toggleItalic: () => { calls.push('italic') },
          toggleUnderline: () => { calls.push('underline') },
          undoEdit: () => { calls.push('undo') },
          redoEdit: () => { calls.push('redo') },
        })
        usePdfViewShortcuts({
          rootRef,
          setLayoutMode: (layout) => { calls.push(`layout:${layout}`) },
          toggleFit: (fit) => { calls.push(`fit:${fit}`) },
          rotateBy: (angle) => { calls.push(`rotate:${angle}`) },
          focusPageInput: () => { calls.push('focusPage') },
          openFind: () => { calls.push('find') },
          zoomInPdf: () => { calls.push('zoomIn') },
          zoomOutPdf: () => { calls.push('zoomOut') },
        })
        return null
      }

      root = createRoot(document.getElementById('host')!)
      await act(() => { root!.render(createElement(PdfHarness)) })

      const primaryMod = platform === 'mac' ? { metaKey: true } : { ctrlKey: true }
      const foreignMod = platform === 'mac' ? { ctrlKey: true } : { metaKey: true }

      // Foreign modifier (physical Ctrl on macOS, Meta on Windows) must NOT trigger PDF edit or view shortcuts
      assert.equal(dispatchKeyDown(dom, annotBox, { key: 'b', code: 'KeyB', ...foreignMod }).defaultPrevented, false)
      assert.equal(dispatchKeyDown(dom, pdfCanvas, { key: 'z', code: 'KeyZ', ...foreignMod }).defaultPrevented, false)
      assert.equal(dispatchKeyDown(dom, pdfCanvas, { key: 'y', code: 'KeyY', ...foreignMod }).defaultPrevented, false)
      assert.equal(dispatchKeyDown(dom, pdfCanvas, { key: 'f', code: 'KeyF', ...foreignMod }).defaultPrevented, false)
      assert.equal(dispatchKeyDown(dom, pdfCanvas, { key: 'R', code: 'KeyR', shiftKey: true, altKey: true, ...foreignMod }).defaultPrevented, false)
      assert.deepEqual(calls, [], `${platform}: foreign modifier must not trigger any PDF shortcut`)

      // Primary modifier (Cmd on macOS, Ctrl on Windows) triggers edit, view, and Shift+Alt+R counterclockwise rotation
      assert.equal(dispatchKeyDown(dom, annotBox, { key: 'b', code: 'KeyB', ...primaryMod }).defaultPrevented, true)
      assert.equal(dispatchKeyDown(dom, pdfCanvas, { key: 'z', code: 'KeyZ', ...primaryMod }).defaultPrevented, true)
      assert.equal(dispatchKeyDown(dom, pdfCanvas, { key: 'y', code: 'KeyY', ...primaryMod }).defaultPrevented, true)
      assert.equal(dispatchKeyDown(dom, pdfCanvas, { key: 'f', code: 'KeyF', ...primaryMod }).defaultPrevented, true)
      assert.equal(dispatchKeyDown(dom, pdfCanvas, { key: 'R', code: 'KeyR', shiftKey: true, ...primaryMod }).defaultPrevented, true)
      assert.equal(dispatchKeyDown(dom, pdfCanvas, { key: 'R', code: 'KeyR', shiftKey: true, altKey: true, ...primaryMod }).defaultPrevented, true)
      assert.deepEqual(calls, ['bold', 'undo', 'redo', 'find', 'rotate:90', 'rotate:270'])
    } finally {
      if (root) await act(() => { root!.unmount() })
      cleanup()
    }
  })
}

// 3. WordEditor: undo/redo listener uses primaryModifierMatches (no ctrlKey || metaKey)
await test('WordEditor undo/redo listener delegates primary modifier detection to primaryModifierMatches', () => {
  const wordSrc = fs.readFileSync(
    path.join(rootDir, 'src/lightweight-office/editors/WordEditor.tsx'),
    'utf8',
  )
  assert.match(
    wordSrc,
    /if\s*\(!primaryModifierMatches\(e,\s*true\)\s*\|\|\s*e\.altKey\)\s*return/,
    'WordEditor.tsx undo/redo listener must use primaryModifierMatches(e, true)',
  )
  assert.doesNotMatch(
    wordSrc,
    /if\s*\(!\(e\.ctrlKey\s*\|\|\s*e\.metaKey\)\s*\|\|\s*e\.altKey\)\s*return/,
    'WordEditor.tsx must not use legacy !(e.ctrlKey || e.metaKey) in undo/redo listener',
  )

  // Verify the exact guard expression across macOS and Windows
  const shouldHandleWordUndo = (e: { ctrlKey: boolean; metaKey: boolean; altKey: boolean }, isMac: boolean) =>
    !(!primaryModifierMatches(e, true, isMac) || e.altKey)

  assert.equal(shouldHandleWordUndo({ ctrlKey: true, metaKey: false, altKey: false }, true), false)
  assert.equal(shouldHandleWordUndo({ ctrlKey: false, metaKey: true, altKey: false }, true), true)
  assert.equal(shouldHandleWordUndo({ ctrlKey: false, metaKey: true, altKey: true }, true), false)
  assert.equal(shouldHandleWordUndo({ ctrlKey: true, metaKey: false, altKey: false }, false), true)
  assert.equal(shouldHandleWordUndo({ ctrlKey: false, metaKey: true, altKey: false }, false), false)
})

// 4. CodeEditor: no hardcoded file/print listener, routes through office-shortcuts with chordOverrides, IME & modal guards
await test('CodeEditor removes hardcoded Shift+S/O/Shift+N/P capture listener and routes via office-shortcuts', () => {
  const codeSrc = fs.readFileSync(
    path.join(rootDir, 'src/lightweight-office/editors/CodeEditor.tsx'),
    'utf8',
  )
  assert.doesNotMatch(
    codeSrc,
    /invokeOfficeAction\('open'/,
    'CodeEditor.tsx must not hardcode open shortcut dispatch',
  )
  assert.doesNotMatch(
    codeSrc,
    /invokeOfficeAction\('newWindow'/,
    'CodeEditor.tsx must not hardcode newWindow shortcut dispatch',
  )
  assert.doesNotMatch(
    codeSrc,
    /invokeOfficeAction\('print'/,
    'CodeEditor.tsx must not hardcode print shortcut dispatch',
  )
})

for (const platform of ['mac', 'win'] as const) {
  await test(`CodeEditor file/print shortcuts respect platform primary modifier, chordOverrides, IME, and modals on ${platform}`, async () => {
    const { dom, cleanup } = setupDomEnv(
      `
        <div id="host"></div>
        <div data-code-editor-root>
          <div class="monaco-editor"><textarea id="monaco-input"></textarea></div>
          <input id="inline-chat-input" />
        </div>
      `,
      platform,
    )
    let root: ReturnType<typeof createRoot> | null = null
    try {
      const calls: string[] = []
      __setActiveForTests('text', {
        open: () => { calls.push('open') },
        saveAs: () => { calls.push('saveAs') },
        newWindow: () => { calls.push('newWindow') },
        print: () => { calls.push('print') },
        save: () => { calls.push('save') },
        find: () => { calls.push('find') },
      })

      function ListenerHost() {
        useGlobalOfficeShortcutListener(true)
        return null
      }
      root = createRoot(document.getElementById('host')!)
      await act(() => { root!.render(createElement(ListenerHost)) })

      const monacoInput = document.getElementById('monaco-input')!
      const inlineChatInput = document.getElementById('inline-chat-input')!
      const primaryMod = platform === 'mac' ? { metaKey: true } : { ctrlKey: true }
      const foreignMod = platform === 'mac' ? { ctrlKey: true } : { metaKey: true }

      // 1. Foreign modifier (physical Control on macOS, Meta on Windows) passes through untouched
      for (const target of [monacoInput, inlineChatInput]) {
        assert.equal(dispatchKeyDown(dom, target, { key: 'o', code: 'KeyO', ...foreignMod }).defaultPrevented, false)
        assert.equal(dispatchKeyDown(dom, target, { key: 'p', code: 'KeyP', ...foreignMod }).defaultPrevented, false)
        assert.equal(dispatchKeyDown(dom, target, { key: 'S', code: 'KeyS', shiftKey: true, ...foreignMod }).defaultPrevented, false)
        assert.equal(dispatchKeyDown(dom, target, { key: 'N', code: 'KeyN', shiftKey: true, ...foreignMod }).defaultPrevented, false)
      }
      assert.deepEqual(calls, [], `${platform}: foreign modifier must pass through in CodeEditor`)

      // 2. Default primary chords fire inside both Monaco and Inline Chat
      assert.equal(dispatchKeyDown(dom, monacoInput, { key: 'o', code: 'KeyO', ...primaryMod }).defaultPrevented, true)
      assert.equal(dispatchKeyDown(dom, monacoInput, { key: 'S', code: 'KeyS', shiftKey: true, ...primaryMod }).defaultPrevented, true)
      assert.equal(dispatchKeyDown(dom, monacoInput, { key: 'N', code: 'KeyN', shiftKey: true, ...primaryMod }).defaultPrevented, true)
      assert.equal(dispatchKeyDown(dom, inlineChatInput, { key: 'p', code: 'KeyP', ...primaryMod }).defaultPrevented, true)
      assert.equal(dispatchKeyDown(dom, monacoInput, { key: 'p', code: 'KeyP', ...primaryMod }).defaultPrevented, true)
      assert.deepEqual(calls, ['open', 'saveAs', 'newWindow', 'print', 'print'])

      // 3. Monaco-owned shortcuts (save, find, bare F12 Go to Definition) remain untouched
      calls.length = 0
      assert.equal(dispatchKeyDown(dom, monacoInput, { key: 's', code: 'KeyS', ...primaryMod }).defaultPrevented, false)
      assert.equal(dispatchKeyDown(dom, monacoInput, { key: 'f', code: 'KeyF', ...primaryMod }).defaultPrevented, false)
      assert.equal(dispatchKeyDown(dom, monacoInput, { key: 'F12', code: 'F12' }).defaultPrevented, false)
      assert.deepEqual(calls, [])

      // 4. Custom chordOverrides rebind open/saveAs/newWindow/print: old defaults stop firing, new chords fire
      saveChordOverrides({
        'file.open': 'Ctrl+Alt+O',
        'file.saveAs': 'Ctrl+Alt+S',
        'file.newWindow': 'Ctrl+Alt+N',
        'file.print': 'Ctrl+Alt+P',
      })
      assert.equal(dispatchKeyDown(dom, monacoInput, { key: 'o', code: 'KeyO', ...primaryMod }).defaultPrevented, false)
      assert.equal(dispatchKeyDown(dom, monacoInput, { key: 'S', code: 'KeyS', shiftKey: true, ...primaryMod }).defaultPrevented, false)
      assert.equal(dispatchKeyDown(dom, monacoInput, { key: 'N', code: 'KeyN', shiftKey: true, ...primaryMod }).defaultPrevented, false)
      assert.equal(dispatchKeyDown(dom, inlineChatInput, { key: 'p', code: 'KeyP', ...primaryMod }).defaultPrevented, false)
      assert.deepEqual(calls, [], 'old default chords must not fire after chordOverrides')

      assert.equal(dispatchKeyDown(dom, monacoInput, { key: 'o', code: 'KeyO', altKey: true, ...primaryMod }).defaultPrevented, true)
      assert.equal(dispatchKeyDown(dom, monacoInput, { key: 's', code: 'KeyS', altKey: true, ...primaryMod }).defaultPrevented, true)
      assert.equal(dispatchKeyDown(dom, monacoInput, { key: 'n', code: 'KeyN', altKey: true, ...primaryMod }).defaultPrevented, true)
      assert.equal(dispatchKeyDown(dom, monacoInput, { key: 'p', code: 'KeyP', altKey: true, ...primaryMod }).defaultPrevented, true)
      assert.deepEqual(calls, ['open', 'saveAs', 'newWindow', 'print'])

      // 5. IME composition skips CodeEditor shortcuts
      calls.length = 0
      assert.equal(dispatchKeyDown(dom, monacoInput, { key: 'o', code: 'KeyO', altKey: true, isComposing: true, ...primaryMod }).defaultPrevented, false)
      assert.equal(dispatchKeyDown(dom, monacoInput, { key: 'p', code: 'KeyP', altKey: true, keyCode: 229, ...primaryMod }).defaultPrevented, false)
      assert.deepEqual(calls, [], 'IME composition must skip CodeEditor shortcuts')

      // 6. Active modal dialog skips CodeEditor shortcuts
      const modal = document.createElement('div')
      modal.setAttribute('role', 'dialog')
      modal.setAttribute('aria-modal', 'true')
      document.body.appendChild(modal)
      assert.equal(dispatchKeyDown(dom, monacoInput, { key: 'o', code: 'KeyO', altKey: true, ...primaryMod }).defaultPrevented, false)
      assert.equal(dispatchKeyDown(dom, monacoInput, { key: 'p', code: 'KeyP', altKey: true, ...primaryMod }).defaultPrevented, false)
      assert.deepEqual(calls, [], 'open modal dialog must skip CodeEditor shortcuts')
      modal.remove()
    } finally {
      saveChordOverrides({})
      if (root) await act(() => { root!.unmount() })
      __setActiveForTests(null)
      cleanup()
    }
  })
}

  console.log(`\n${passed} editor primary-modifier shortcut tests passed`)
  if (process.exitCode) process.exit(1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
