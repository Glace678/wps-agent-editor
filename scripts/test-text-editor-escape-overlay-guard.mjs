/**
 * Unit/component regression tests for TextEditor root Escape overlay/modal guard:
 * 1. FindBar + "More options" Radix dropdown menu open -> single Escape closes only the
 *    dropdown menu, preserves FindBar, and does not steal focus to textarea; second Escape
 *    closes FindBar and restores textarea focus.
 * 2. FindBar + GoToLineDialog (NotepadModal) open -> single Escape closes only the dialog
 *    via useModalDialog, preserves FindBar, and restores focus to FindBar input (not
 *    overwritten by closeFind rAF); second Escape closes FindBar and restores textarea focus.
 * 3. FindBar + InsertLinkDialog (NotepadModal) open -> single Escape closes only the dialog
 *    and preserves FindBar.
 * 4. Chinese IME composition inside FindBar input -> Escape during composition and Safari
 *    post-compositionend grace window does not close FindBar.
 * 5. Structural guard: TextEditor.tsx handleKeyDown checks event.defaultPrevented,
 *    hasOpenModalDialog(), and open menus, and does not duplicate NotepadModal Escape branches.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { configureTauriBindings, desktopApi } from '../src/platform/index.ts'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function testStructuralContract() {
  const source = fs.readFileSync(
    path.join(repoRoot, 'src/lightweight-office/editors/TextEditor.tsx'),
    'utf8',
  )
  const handlerMatch = source.match(/const handleKeyDown = [\s\S]*?\n  \}/)
  assert.ok(handlerMatch, 'TextEditor.tsx must define handleKeyDown')
  const handlerBody = handlerMatch[0]

  assert.match(handlerBody, /if\s*\(\s*event\.defaultPrevented\s*\)\s*return/, 'handleKeyDown must guard event.defaultPrevented')
  assert.match(handlerBody, /if\s*\(\s*hasOpenModalDialog\(\)\s*\)\s*return/, 'handleKeyDown must guard hasOpenModalDialog()')
  assert.match(
    handlerBody,
    /document\.querySelector\(\s*['"]\[role="menu"\],\s*\[data-radix-menu-content\]\[data-state="open"\]['"]\s*\)/,
    'handleKeyDown must guard open dropdown menus',
  )
  assert.match(handlerBody, /event\.preventDefault\(\)/, 'handleKeyDown must preventDefault when closing FindBar')
  assert.match(handlerBody, /event\.stopPropagation\(\)/, 'handleKeyDown must stopPropagation when closing FindBar')
  assert.doesNotMatch(handlerBody, /setGoToOpen\s*\(\s*false\s*\)/, 'handleKeyDown must not duplicate GoToLineDialog Escape close')
  assert.doesNotMatch(handlerBody, /setPageSetupOpen\s*\(\s*false\s*\)/, 'handleKeyDown must not duplicate PageSetupDialog Escape close')
  assert.doesNotMatch(handlerBody, /setSaveAsOpen\s*\(\s*false\s*\)/, 'handleKeyDown must not duplicate SaveAsDialog Escape close')
  assert.doesNotMatch(handlerBody, /setLinkDialogOpen\s*\(\s*false\s*\)/, 'handleKeyDown must not duplicate InsertLinkDialog Escape close')
}

async function run() {
  testStructuralContract()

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
  if (!dom.window.CompositionEvent) {
    class CompositionEventPolyfill extends dom.window.Event {
      constructor(type, params = {}) {
        super(type, params)
        this.data = params.data ?? ''
      }
    }
    Object.defineProperty(dom.window, 'CompositionEvent', {
      value: CompositionEventPolyfill,
      configurable: true,
    })
  }
  dom.window.HTMLElement.prototype.scrollIntoView = () => {}
  dom.window.HTMLElement.prototype.hasPointerCapture = () => false
  dom.window.HTMLElement.prototype.setPointerCapture = () => {}
  dom.window.HTMLElement.prototype.releasePointerCapture = () => {}
  dom.window.HTMLElement.prototype.attachEvent = () => {}
  dom.window.HTMLElement.prototype.detachEvent = () => {}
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
    InputEvent: dom.window.InputEvent,
    CompositionEvent: dom.window.CompositionEvent,
    FocusEvent: dom.window.FocusEvent,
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

  const txtFile = '/tmp/synthetic-text-editor-escape/note.txt'
  const syntheticContents = new Map([
    [txtFile, 'Line 1 Alpha\nLine 2 Beta\nLine 3 Alpha\n'],
  ])

  configureTauriBindings({
    invoke: async (command, args) => {
      if (command === 'documents_read_file') {
        const filePath = String(args?.path ?? '')
        return new TextEncoder().encode(syntheticContents.get(filePath) ?? '')
      }
      if (command === 'files_stat') {
        const filePath = String(args?.path ?? '')
        const text = syntheticContents.get(filePath)
        if (text === undefined) return { exists: false, isDirectory: false, size: 0, modifiedAt: 0 }
        return { exists: true, isDirectory: false, size: text.length, modifiedAt: 1_788_825_600_000 }
      }
      if (command === 'files_get_recent' || command === 'documents_list_fonts') return []
      return null
    },
  })
  desktopApi.files.registerGrant({ path: txtFile, grantId: 'escape-txt-grant' }, 'document')

  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { TextEditor } = await import('../src/lightweight-office/editors/TextEditor.tsx')
  const { invokeOfficeAction } = await import('../src/lib/office-shortcuts/index.ts')
  const { __resetImeCompositionStateForTests } = await import('../src/lib/ime.ts')

  const host = dom.window.document.getElementById('root')
  let root = null

  const flushFrames = async (count = 3) => {
    for (let i = 0; i < count; i += 1) {
      await act(async () => {
        await new Promise((r) => dom.window.setTimeout(r, 10))
      })
    }
  }

  const dispatchEscape = (target, opts = {}) => {
    const ev = new dom.window.KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
      isComposing: opts.isComposing ?? false,
    })
    if (typeof opts.keyCode === 'number') {
      Object.defineProperty(ev, 'keyCode', { value: opts.keyCode })
    }
    target.dispatchEvent(ev)
    return ev
  }

  const waitForTextarea = async () => {
    for (let i = 0; i < 40; i += 1) {
      const el = host.querySelector('[data-testid="text-editor-input"]')
      if (el) return el
      await act(async () => {
        await new Promise((r) => dom.window.setTimeout(r, 15))
      })
    }
    throw new Error('Timed out waiting for text-editor-input')
  }

  try {
    root = createRoot(host)
    await act(async () => {
      root.render(createElement(TextEditor, {
        filePath: txtFile,
        showTabBar: false,
        onReady: () => {},
        onDirty: () => {},
        onSaveSuccess: () => {},
        onRegisterSave: () => {},
      }))
    })

    const textarea = await waitForTextarea()
    textarea.focus()

    // --- Case 1: FindBar + "More options" Radix dropdown menu ---
    await act(async () => {
      invokeOfficeAction('find')
    })
    await flushFrames()
    const findInput1 = host.querySelector('[data-testid="text-find-input"]')
    assert.ok(findInput1, 'FindBar input should be mounted after opening find')
    assert.equal(dom.window.document.activeElement, findInput1, 'FindBar input should receive focus')

    const moreOptionsBtn = findInput1
      .closest('.flex.min-w-0.items-center')
      ?.querySelector('button[aria-haspopup="menu"]')
    assert.ok(moreOptionsBtn, 'FindBar should render More options menu trigger')

    await act(async () => {
      moreOptionsBtn.focus()
      moreOptionsBtn.dispatchEvent(new dom.window.PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        ctrlKey: false,
      }))
    })
    await flushFrames()

    const openMenu = dom.window.document.querySelector('[role="menu"], [data-radix-menu-content][data-state="open"]')
    assert.ok(openMenu, 'More options dropdown menu should be open')

    await act(async () => {
      dispatchEscape(openMenu)
    })
    await flushFrames()

    assert.equal(
      dom.window.document.querySelector('[role="menu"], [data-radix-menu-content][data-state="open"]'),
      null,
      '1st Escape should close the dropdown menu',
    )
    assert.ok(
      host.querySelector('[data-testid="text-find-input"]'),
      '1st Escape with open dropdown menu must NOT close FindBar',
    )
    assert.notEqual(
      dom.window.document.activeElement,
      textarea,
      '1st Escape closing dropdown menu must not steal focus back to textarea',
    )

    // 2nd Escape now closes FindBar and restores focus to textarea
    await act(async () => {
      const activeFindInput = host.querySelector('[data-testid="text-find-input"]')
      activeFindInput.focus()
      dispatchEscape(activeFindInput)
    })
    await flushFrames()
    assert.equal(host.querySelector('[data-testid="text-find-input"]'), null, '2nd Escape should close FindBar')
    assert.equal(dom.window.document.activeElement, textarea, 'Closing FindBar should restore focus to textarea')

    // --- Case 2: FindBar + GoToLineDialog (NotepadModal) ---
    await act(async () => {
      invokeOfficeAction('find')
    })
    await flushFrames()
    const findInput2 = host.querySelector('[data-testid="text-find-input"]')
    assert.ok(findInput2, 'FindBar should reopen')
    findInput2.focus()
    assert.equal(dom.window.document.activeElement, findInput2)

    await act(async () => {
      invokeOfficeAction('goTo')
    })
    await flushFrames()
    const goToInput = dom.window.document.getElementById('notepad-go-to-line')
    assert.ok(goToInput, 'GoToLineDialog input should be mounted')
    assert.ok(
      dom.window.document.querySelector('[role="dialog"][aria-modal="true"]'),
      'GoToLineDialog should mount modal dialog',
    )

    await act(async () => {
      dispatchEscape(goToInput)
    })
    await flushFrames()

    assert.equal(
      dom.window.document.querySelector('[role="dialog"][aria-modal="true"]'),
      null,
      '1st Escape should close GoToLineDialog via useModalDialog',
    )
    assert.ok(
      host.querySelector('[data-testid="text-find-input"]'),
      '1st Escape with open GoToLineDialog must NOT close FindBar',
    )
    assert.equal(
      dom.window.document.activeElement,
      findInput2,
      'Closing GoToLineDialog should restore focus to previously focused FindBar input',
    )

    // 2nd Escape closes FindBar and restores focus to textarea
    await act(async () => {
      dispatchEscape(findInput2)
    })
    await flushFrames()
    assert.equal(host.querySelector('[data-testid="text-find-input"]'), null, '2nd Escape should close FindBar')
    assert.equal(dom.window.document.activeElement, textarea, 'Closing FindBar should restore focus to textarea')

    // --- Case 3: FindBar + InsertLinkDialog (NotepadModal) ---
    await act(async () => {
      invokeOfficeAction('find')
    })
    await flushFrames()
    const findInput3 = host.querySelector('[data-testid="text-find-input"]')
    assert.ok(findInput3, 'FindBar should open before InsertLinkDialog')
    textarea.focus()

    await act(async () => {
      invokeOfficeAction('hyperlink')
    })
    await flushFrames()
    const linkAddressInput = dom.window.document.getElementById('notepad-link-address')
    assert.ok(linkAddressInput, 'InsertLinkDialog should be mounted')

    await act(async () => {
      dispatchEscape(linkAddressInput)
    })
    await flushFrames()

    assert.equal(
      dom.window.document.querySelector('[role="dialog"][aria-modal="true"]'),
      null,
      '1st Escape should close InsertLinkDialog via useModalDialog',
    )
    assert.ok(
      host.querySelector('[data-testid="text-find-input"]'),
      '1st Escape with open InsertLinkDialog must NOT close FindBar',
    )

    // --- Case 4: Chinese IME composition in FindBar input ---
    const findInput4 = host.querySelector('[data-testid="text-find-input"]')
    assert.ok(findInput4)
    findInput4.focus()

    await act(async () => {
      findInput4.dispatchEvent(new dom.window.CompositionEvent('compositionstart', { bubbles: true, data: 'ceshi' }))
      dispatchEscape(findInput4, { isComposing: true, keyCode: 27 })
      dispatchEscape(findInput4, { isComposing: false, keyCode: 229 })
      findInput4.dispatchEvent(new dom.window.CompositionEvent('compositionend', { bubbles: true, data: '测试' }))
      // Immediate Safari / WKWebView trailing Escape inside grace window
      dispatchEscape(findInput4, { isComposing: false, keyCode: 27 })
    })
    await flushFrames()
    assert.ok(
      host.querySelector('[data-testid="text-find-input"]'),
      'Escape during IME composition or post-compositionend grace window must NOT close FindBar',
    )

    // Wait past the 50ms grace window; normal Escape closes FindBar
    await act(async () => {
      await new Promise((r) => dom.window.setTimeout(r, 80))
    })
    __resetImeCompositionStateForTests(dom.window.document)
    await act(async () => {
      dispatchEscape(findInput4, { isComposing: false, keyCode: 27 })
    })
    await flushFrames()
    assert.equal(host.querySelector('[data-testid="text-find-input"]'), null, 'Normal Escape after IME should close FindBar')
    assert.equal(dom.window.document.activeElement, textarea, 'Normal Escape closing FindBar should focus textarea')

    console.log('PASS test-text-editor-escape-overlay-guard')
  } finally {
    if (root) {
      await act(async () => {
        root.unmount()
      })
    }
    for (const [key, desc] of savedGlobals) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
    dom.window.close()
  }
}

run().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
