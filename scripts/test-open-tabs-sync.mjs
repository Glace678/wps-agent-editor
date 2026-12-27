/**
 * Unit tests verifying LightweightDocumentEditor syncs the complete open tab list
 * to the desktop host on tab open, tab switch (without duplicate IPC), Save As,
 * and tab close (including closing the last tab).
 */
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { configureTauriBindings } from '../src/platform/index.ts'
import { forgetFileGrant, registerFileGrant } from '../src/platform/grants.ts'

async function run() {
  // 1. Full LightweightDocumentEditor lifecycle test in JSDOM.
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  })

  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  if (!dom.window.PointerEvent) {
    class PointerEventPolyfill extends dom.window.MouseEvent {
      constructor(type, params = {}) {
        super(type, params)
        this.pointerId = params.pointerId ?? 1
        this.pointerType = params.pointerType ?? 'mouse'
      }
    }
    Object.defineProperty(dom.window, 'PointerEvent', {
      value: PointerEventPolyfill,
      configurable: true,
    })
  }
  dom.window.HTMLElement.prototype.scrollIntoView = () => {}
  dom.window.HTMLElement.prototype.hasPointerCapture = () => false
  dom.window.HTMLElement.prototype.setPointerCapture = () => {}
  dom.window.HTMLElement.prototype.releasePointerCapture = () => {}
  Object.defineProperty(dom.window, 'matchMedia', {
    configurable: true,
    value: () => ({
      matches: false,
      media: '',
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() { return false },
    }),
  })
  Object.defineProperty(dom.window, 'ResizeObserver', {
    configurable: true,
    value: ResizeObserverStub,
  })

  const globalMap = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Range: dom.window.Range,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    PointerEvent: dom.window.PointerEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    CustomEvent: dom.window.CustomEvent,
    DOMRect: dom.window.DOMRect,
    ResizeObserver: ResizeObserverStub,
    localStorage: dom.window.localStorage,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: (cb) => dom.window.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id) => dom.window.clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }

  const savedGlobals = new Map()
  for (const [key, value] of Object.entries(globalMap)) {
    savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const reportPath = '/tmp/wae-open-tabs-sync/report.txt'
  const notesPath = '/tmp/wae-open-tabs-sync/notes.txt'
  const finalPath = '/tmp/wae-open-tabs-sync/final.txt'
  const contents = new Map([
    [reportPath, 'report body'],
    [notesPath, 'notes body'],
  ])
  const openFilesCalls = []
  const currentFileCalls = []

  registerFileGrant({ path: reportPath, grantId: 'grant-report' }, 'document')
  registerFileGrant({ path: notesPath, grantId: 'grant-notes' }, 'document')

  configureTauriBindings({
    invoke: async (command, args) => {
      if (command === 'documents_set_open_files') {
        const files = Array.isArray(args?.files)
          ? args.files.map((entry) => entry.path)
          : []
        openFilesCalls.push(files)
        return { success: true }
      }
      if (command === 'documents_set_current_file') {
        currentFileCalls.push(args?.path ?? null)
        return { success: true }
      }
      if (command === 'documents_read_file') {
        const filePath = String(args?.path ?? '')
        return new TextEncoder().encode(contents.get(filePath) ?? '')
      }
      if (command === 'files_stat') {
        const filePath = String(args?.path ?? '')
        const text = contents.get(filePath)
        if (text === undefined) {
          return { exists: false, size: 0, modifiedAt: 0, createdAt: 0, extension: 'txt' }
        }
        return {
          exists: true,
          size: text.length,
          modifiedAt: 1_788_825_600_000,
          createdAt: 1_788_825_600_000,
          extension: 'txt',
        }
      }
      if (command === 'files_select_save_file') {
        return { path: finalPath, grantId: 'grant-final' }
      }
      if (command === 'documents_save_text') {
        const filePath = String(args?.path ?? '')
        contents.set(filePath, String(args?.text ?? ''))
        return { success: true }
      }
      if (command === 'files_open') {
        const filePath = String(args?.path ?? '')
        return { path: filePath, grantId: 'grant-final', recent: [] }
      }
      if (command === 'files_session_save') return null
      if (command === 'files_get_recent') return []
      if (command === 'documents_list_fonts') return []
      return { success: true }
    },
    listen: async () => () => {},
  })

  const { createElement, act } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { LightweightDocumentEditor, normalizeOpenTabPaths } = await import('../src/lightweight-office/LightweightDocumentEditor.tsx')
  {
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    Object.defineProperty(globalThis, 'navigator', {
      value: { platform: 'Win32' },
      configurable: true,
    })
    try {
      const a = normalizeOpenTabPaths(['C:\\Temp\\Report.docx', 'c:/temp/report.docx', 'C:\\Temp\\Notes.txt'])
      const b = normalizeOpenTabPaths(['c:/temp/notes.txt', 'C:\\Temp\\Report.docx'])
      assert.deepEqual(a.paths, ['C:\\Temp\\Report.docx', 'C:\\Temp\\Notes.txt'])
      assert.equal(a.signature, b.signature, 'reordered/case-variant Windows paths must produce the same signature')
    } finally {
      if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav)
      else delete globalThis.navigator
    }
  }
  const { useEditorStore } = await import('../src/stores/editor.store.ts')
  const { useFileSessionStore } = await import('../src/stores/file-session.store.ts')

  const host = dom.window.document.getElementById('root')
  let root = null

  async function flushMicrotasks(rounds = 4) {
    for (let i = 0; i < rounds; i += 1) {
      await act(async () => {
        await new Promise((resolve) => dom.window.setTimeout(resolve, 15))
      })
    }
  }

  try {
    useEditorStore.getState().setCurrentFile(null)
    useFileSessionStore.getState().setDocuments([], null)

    root = createRoot(host)
    await act(async () => {
      root.render(createElement(LightweightDocumentEditor))
    })
    await flushMicrotasks()
    assert.deepEqual(openFilesCalls, [], 'empty initial mount should not emit redundant setOpenFiles([])')

    // Open tab 1: report.txt
    await act(async () => {
      useEditorStore.getState().setCurrentFile(reportPath)
    })
    await flushMicrotasks()
    assert.deepEqual(openFilesCalls, [[reportPath]], 'opening first tab must sync [report.txt]')

    // Open tab 2: notes.txt
    await act(async () => {
      useEditorStore.getState().setCurrentFile(notesPath)
    })
    await flushMicrotasks()
    assert.deepEqual(
      openFilesCalls,
      [[reportPath], [reportPath, notesPath]],
      'opening second tab must sync both open tabs',
    )

    // Switch active tab back to report.txt and back to notes.txt -> NO duplicate setOpenFiles IPC
    const countBeforeSwitch = openFilesCalls.length
    await act(async () => {
      useEditorStore.getState().setCurrentFile(reportPath)
    })
    await flushMicrotasks()
    await act(async () => {
      useEditorStore.getState().setCurrentFile(notesPath)
    })
    await flushMicrotasks()
    assert.equal(
      openFilesCalls.length,
      countBeforeSwitch,
      'switching between already-open tabs must not emit duplicate setOpenFiles IPC calls',
    )

    // Save As on active tab notes.txt -> final.txt via the active tab's File -> Save As menu
    const fileMenuButtons = [...dom.window.document.querySelectorAll('[data-testid="notepad-menu-file"]')]
    const fileMenuBtn = fileMenuButtons.find((btn) => !btn.closest('[hidden], .hidden')) ?? fileMenuButtons.at(-1)
    assert.ok(fileMenuBtn, 'Active TextEditor File menu trigger should be present')
    await act(async () => {
      fileMenuBtn.dispatchEvent(new dom.window.PointerEvent('pointerdown', { bubbles: true, button: 0 }))
      fileMenuBtn.click()
    })
    await flushMicrotasks()

    const saveAsItem = [...dom.window.document.querySelectorAll('[role="menuitem"]')].find((el) =>
      /另存为|Save As/i.test((el.textContent ?? '').trim()),
    )
    assert.ok(saveAsItem, 'Save As menu item should be present')
    await act(async () => {
      saveAsItem.click()
    })
    await flushMicrotasks()

    const saveAsDialog = dom.window.document.querySelector('[role="dialog"]')
    assert.ok(saveAsDialog, 'Save As dialog should open')
    const confirmSaveAsBtn = [...saveAsDialog.querySelectorAll('button')].find((btn) =>
      /^(另存为|保存|确定|Save As|Save|Confirm)$/i.test((btn.textContent ?? '').trim())
      || /选择保存位置|Choose|Save/i.test((btn.textContent ?? '').trim()),
    ) ?? [...saveAsDialog.querySelectorAll('button')].at(-1)
    assert.ok(confirmSaveAsBtn, 'Save As dialog confirm button should be present')
    await act(async () => {
      confirmSaveAsBtn.click()
    })
    await flushMicrotasks(8)

    assert.deepEqual(
      openFilesCalls.at(-1),
      [reportPath, finalPath],
      'Save As must replace notes.txt with final.txt in the synced open-file list',
    )

    // Close background tab report.txt via its tab close button
    const closeButtons = [...dom.window.document.querySelectorAll('[role="tab"] button')]
    assert.equal(closeButtons.length, 2, 'two tabs should each expose a close button')
    await act(async () => {
      closeButtons[0].click()
    })
    await flushMicrotasks()
    assert.deepEqual(
      openFilesCalls.at(-1),
      [finalPath],
      'closing background tab must remove it from the synced open-file list',
    )

    // Close the last remaining tab final.txt
    const remainingCloseBtn = dom.window.document.querySelector('[role="tab"] button')
    assert.ok(remainingCloseBtn, 'remaining tab should expose a close button')
    await act(async () => {
      remainingCloseBtn.click()
    })
    await flushMicrotasks()
    assert.deepEqual(
      openFilesCalls.at(-1),
      [],
      'closing the last tab must sync an empty open-file list',
    )

    console.log('PASS  LightweightDocumentEditor open tabs sync lifecycle')
  } finally {
    if (root) {
      await act(async () => { root.unmount() })
    }
    useEditorStore.getState().setCurrentFile(null)
    useFileSessionStore.getState().setDocuments([], null)
    forgetFileGrant(reportPath)
    forgetFileGrant(notesPath)
    forgetFileGrant(finalPath)
    configureTauriBindings(undefined)
    for (const [key, descriptor] of savedGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
    dom.window.close()
  }
}

await run()
