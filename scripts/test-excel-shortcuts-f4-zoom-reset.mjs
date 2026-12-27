/**
 * Unit tests for:
 *  1. Advertised Excel toolbar shortcut resolution & guard rails.
 *  2. @fortune-sheet/core selective preventDefault, Shift+F2 routing, and F4 anchor cycling.
 *  3. Excel zoom reset when the zoom dropdown is closed OR already open.
 */
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import * as fortuneCore from '@fortune-sheet/core'
import {
  resolveExcelShortcutCommand,
  shouldIgnoreExcelShortcutEvent,
} from '../src/lightweight-office/utils/excel-shortcut-dispatch.ts'
import { triggerFortuneZoom } from '../src/lightweight-office/editors/use-excel-viewport-layout.tsx'

let passed = 0
function test(name, fn) {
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

function installDomGlobals() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  const keys = [
    'window',
    'document',
    'Element',
    'HTMLElement',
    'Node',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'DOMParser',
    'getComputedStyle',
  ]
  const previous = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const overrides = {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    DOMParser: dom.window.DOMParser,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  }
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  return {
    dom,
    cleanup() {
      for (const [key, desc] of previous) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else delete globalThis[key]
      }
      dom.window.close()
    },
  }
}

function makeKeyEvent(partial) {
  let prevented = false
  let stopped = false
  return {
    key: '',
    code: '',
    keyCode: 0,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    isComposing: false,
    defaultPrevented: false,
    target: null,
    preventDefault() {
      prevented = true
      this.defaultPrevented = true
    },
    stopPropagation() {
      stopped = true
    },
    get wasPrevented() {
      return prevented
    },
    get wasStopped() {
      return stopped
    },
    ...partial,
  }
}

function makeMinimalFortuneCtx() {
  const ctx = fortuneCore.defaultContext()
  ctx.currentSheetId = 'sheet-1'
  ctx.sheetFocused = true
  ctx.allowEdit = true
  ctx.luckysheetCellUpdate = []
  ctx.luckysheet_select_save = [{
    row: [0, 0],
    column: [0, 0],
    row_focus: 0,
    column_focus: 0,
  }]
  ctx.luckysheetfile = [{
    id: 'sheet-1',
    name: 'Sheet1',
    status: 1,
    order: 0,
    row: 10,
    column: 10,
    config: {},
    data: Array.from({ length: 10 }, () => Array.from({ length: 10 }, () => null)),
  }]
  ctx.luckysheetfile[0].data[0][0] = { v: 10, m: '10' }
  return ctx
}

function setEditorCaret(editor, offset) {
  const walker = document.createTreeWalker(editor, 4)
  let consumed = 0
  let lastNode = null
  let node = walker.nextNode()
  while (node) {
    const len = node.nodeValue ? node.nodeValue.length : 0
    if (offset <= consumed + len) {
      const range = document.createRange()
      range.setStart(node, Math.max(0, offset - consumed))
      range.collapse(true)
      const sel = window.getSelection()
      sel.removeAllRanges()
      sel.addRange(range)
      return
    }
    consumed += len
    lastNode = node
    node = walker.nextNode()
  }
  if (lastNode) {
    const range = document.createRange()
    range.setStart(lastNode, lastNode.nodeValue.length)
    range.collapse(true)
    const sel = window.getSelection()
    sel.removeAllRanges()
    sel.addRange(range)
  }
}

const env = installDomGlobals()
try {
  // 1. All 10 advertised chords resolve to their real toolbar commands.
  test('resolves all 10 advertised Excel toolbar shortcuts', () => {
    const cases = [
      [{ key: 'i', code: 'KeyI', ctrlKey: true }, 'italic'],
      [{ key: 'u', code: 'KeyU', ctrlKey: true }, 'underline'],
      [{ key: '5', code: 'Digit5', ctrlKey: true }, 'strike-through'],
      [{ key: '$', code: 'Digit4', ctrlKey: true, shiftKey: true }, 'currency-format'],
      [{ key: '%', code: 'Digit5', ctrlKey: true, shiftKey: true }, 'percentage-format'],
      [{ key: '&', code: 'Digit7', ctrlKey: true, shiftKey: true }, 'border-all'],
      [{ key: 'k', code: 'KeyK', ctrlKey: true }, 'link'],
      [{ key: 'F2', code: 'F2', shiftKey: true }, 'comment'],
      [{ key: 'L', code: 'KeyL', ctrlKey: true, shiftKey: true }, 'filter'],
      [{ key: '=', code: 'Equal', altKey: true }, 'formula-sum'],
    ]
    for (const [ev, expected] of cases) {
      assert.equal(resolveExcelShortcutCommand(makeKeyEvent(ev)), expected, `expected ${expected}`)
    }
    // Non-advertised or modified chords must return null.
    assert.equal(resolveExcelShortcutCommand(makeKeyEvent({ key: 'F2', code: 'F2' })), null)
    assert.equal(resolveExcelShortcutCommand(makeKeyEvent({ key: 'F4', code: 'F4', altKey: true })), null)
    assert.equal(resolveExcelShortcutCommand(makeKeyEvent({ key: 's', code: 'KeyS', ctrlKey: true })), null)
    assert.equal(resolveExcelShortcutCommand(makeKeyEvent({ key: 'b', code: 'KeyB', ctrlKey: true })), null)
  })

  // 2. Guards reject outside focus, IME composition, modals/inputs, and cell edit mode.
  test('guards block IME composition, outside focus, inputs, and cell edit mode', () => {
    const shell = document.createElement('div')
    shell.className = 'excel-editor-shell'
    const overlay = document.createElement('div')
    overlay.className = 'fortune-sheet-overlay'
    const inputBox = document.createElement('div')
    inputBox.className = 'luckysheet-input-box'
    inputBox.style.zIndex = '-1'
    inputBox.getClientRects = () => [{ width: 80, height: 22 }]
    const cellInput = document.createElement('div')
    cellInput.className = 'luckysheet-cell-input'
    inputBox.appendChild(cellInput)
    const fxInput = document.createElement('div')
    fxInput.className = 'fortune-fx-input'
    const nativeInput = document.createElement('input')
    const outside = document.createElement('div')
    shell.append(overlay, inputBox, fxInput, nativeInput)
    document.body.append(shell, outside)

    // Ready mode (focus on overlay or hidden cellInput) is allowed.
    assert.equal(shouldIgnoreExcelShortcutEvent(shell, makeKeyEvent({ key: 'i', ctrlKey: true, target: overlay }), false), false)
    assert.equal(shouldIgnoreExcelShortcutEvent(shell, makeKeyEvent({ key: 'i', ctrlKey: true, target: cellInput }), false), false)

    // IME composition guards.
    assert.equal(shouldIgnoreExcelShortcutEvent(shell, makeKeyEvent({ key: 'i', ctrlKey: true, isComposing: true, target: overlay }), false), true)
    assert.equal(shouldIgnoreExcelShortcutEvent(shell, makeKeyEvent({ key: 'i', ctrlKey: true, keyCode: 229, target: overlay }), false), true)

    // Focus outside shell.
    assert.equal(shouldIgnoreExcelShortcutEvent(shell, makeKeyEvent({ key: 'i', ctrlKey: true, target: outside }), false), true)

    // Native input / formula bar focus.
    assert.equal(shouldIgnoreExcelShortcutEvent(shell, makeKeyEvent({ key: 'i', ctrlKey: true, target: nativeInput }), false), true)
    assert.equal(shouldIgnoreExcelShortcutEvent(shell, makeKeyEvent({ key: 'i', ctrlKey: true, target: fxInput }), false), true)

    // Cell edit mode via isEditingCell flag OR visible input box (zIndex >= 0).
    assert.equal(shouldIgnoreExcelShortcutEvent(shell, makeKeyEvent({ key: 'i', ctrlKey: true, target: cellInput }), true), true)
    inputBox.style.zIndex = '19'
    assert.equal(shouldIgnoreExcelShortcutEvent(shell, makeKeyEvent({ key: 'i', ctrlKey: true, target: cellInput }), false), true)

    shell.remove()
    outside.remove()
  })

  // 3. @fortune-sheet/core handleWithCtrlOrMetaKey calls preventDefault() ONLY for handled chords.
  test('Fortune core handleWithCtrlOrMetaKey only calls preventDefault for handled chords', () => {
    const cellInput = document.createElement('div')
    const fxInput = document.createElement('div')

    for (const [key, code] of [
      ['b', 'KeyB'],
      ['f', 'KeyF'],
      ['h', 'KeyH'],
      ['a', 'KeyA'],
    ]) {
      const ctx = makeMinimalFortuneCtx()
      const ev = makeKeyEvent({ key, code, ctrlKey: true })
      fortuneCore.handleWithCtrlOrMetaKey(ctx, {}, ev, cellInput, fxInput, () => {}, () => {})
      assert.equal(ev.wasPrevented, true, `Ctrl+${key.toUpperCase()} should call preventDefault`)
    }

    for (const evInit of [
      { key: 'i', code: 'KeyI', ctrlKey: true },
      { key: 'u', code: 'KeyU', ctrlKey: true },
      { key: '5', code: 'Digit5', ctrlKey: true },
      { key: 'k', code: 'KeyK', ctrlKey: true },
      { key: 's', code: 'KeyS', ctrlKey: true },
      { key: 'p', code: 'KeyP', ctrlKey: true },
      { key: 'w', code: 'KeyW', ctrlKey: true },
      { key: 'L', code: 'KeyL', ctrlKey: true, shiftKey: true },
      { key: '$', code: 'Digit4', ctrlKey: true, shiftKey: true },
      { key: '%', code: 'Digit5', ctrlKey: true, shiftKey: true },
      { key: '&', code: 'Digit7', ctrlKey: true, shiftKey: true },
    ]) {
      const ctx = makeMinimalFortuneCtx()
      const ev = makeKeyEvent(evInit)
      fortuneCore.handleWithCtrlOrMetaKey(ctx, {}, ev, cellInput, fxInput, () => {}, () => {})
      assert.equal(ev.wasPrevented, false, `Unhandled chord ${evInit.code} (shift=${Boolean(evInit.shiftKey)}) must NOT call preventDefault`)
    }
  })

  // 4. @fortune-sheet/core handleGlobalKeyDown routes Shift+F2 away from cell edit while keeping bare F2.
  test('Fortune core routes Shift+F2 away from cell edit and keeps bare F2', () => {
    const cellInput = document.createElement('div')
    const fxInput = document.createElement('div')
    document.body.append(cellInput, fxInput)

    const ctxShift = makeMinimalFortuneCtx()
    const shiftF2 = makeKeyEvent({ key: 'F2', code: 'F2', keyCode: 113, shiftKey: true })
    fortuneCore.handleGlobalKeyDown(ctxShift, cellInput, fxInput, shiftF2, {}, () => {}, () => {}, null)
    assert.deepEqual(ctxShift.luckysheetCellUpdate, [], 'Shift+F2 must not enter cell edit mode')
    assert.equal(shiftF2.wasPrevented, false, 'Shift+F2 must not be prevented by F2 cell-edit handler')

    const ctxBare = makeMinimalFortuneCtx()
    const bareF2 = makeKeyEvent({ key: 'F2', code: 'F2', keyCode: 113 })
    fortuneCore.handleGlobalKeyDown(ctxBare, cellInput, fxInput, bareF2, {}, () => {}, () => {}, null)
    assert.deepEqual(ctxBare.luckysheetCellUpdate, [0, 0], 'Bare F2 must still enter cell edit mode')
    assert.equal(bareF2.wasPrevented, true)

    cellInput.remove()
    fxInput.remove()
  })

  // 5. F4 cycles A1 -> $A$1 -> A$1 -> $A1 -> A1 in both cellInput and fxInput.
  test('F4 cycles reference anchors in cellInput and fxInput without stealing fxInput focus', () => {
    const cellInput = document.createElement('div')
    cellInput.tabIndex = 0
    const fxInput = document.createElement('div')
    fxInput.tabIndex = 0
    document.body.append(cellInput, fxInput)

    // Case A: editing =A1 in cellInput.
    const ctx = makeMinimalFortuneCtx()
    ctx.luckysheetCellUpdate = [0, 0]
    cellInput.textContent = '=A1'
    fxInput.textContent = '=A1'
    cellInput.focus()
    setEditorCaret(cellInput, 3)

    const expectedCycle = ['=$A$1', '=A$1', '=$A1', '=A1']
    for (const expected of expectedCycle) {
      const ev = makeKeyEvent({ key: 'F4', code: 'F4', keyCode: 115 })
      fortuneCore.handleGlobalKeyDown(ctx, cellInput, fxInput, ev, {}, () => {}, () => {}, null)
      assert.equal(ev.wasPrevented, true)
      assert.equal(cellInput.textContent, expected)
      assert.equal(fxInput.textContent, expected)
    }

    // Case B: editing =SUM(A1:B2) in fxInput with caret on A1 preserves focus on fxInput.
    cellInput.textContent = '=SUM(A1:B2)'
    fxInput.textContent = '=SUM(A1:B2)'
    fxInput.focus()
    assert.equal(document.activeElement, fxInput)
    setEditorCaret(fxInput, 7) // right after A1

    const evFx = makeKeyEvent({ key: 'F4', code: 'F4', keyCode: 115 })
    fortuneCore.handleGlobalKeyDown(ctx, cellInput, fxInput, evFx, {}, () => {}, () => {}, null)
    assert.equal(fxInput.textContent, '=SUM($A$1:B2)')
    assert.equal(cellInput.textContent, '=SUM($A$1:B2)')
    assert.equal(document.activeElement, fxInput, 'F4 in formula bar must keep focus on fxInput')

    // Case C: sheet-qualified reference =Sheet1!B3 cycles B3, not Sheet1.
    fxInput.textContent = '=Sheet1!B3'
    setEditorCaret(fxInput, fxInput.textContent.length)
    fortuneCore.handleGlobalKeyDown(ctx, cellInput, fxInput, makeKeyEvent({ key: 'F4', code: 'F4', keyCode: 115 }), {}, () => {}, () => {}, null)
    assert.equal(fxInput.textContent, '=Sheet1!$B$3')

    // Case D: string literal ="A1" and plain text A1 are left untouched.
    fxInput.textContent = '="A1"'
    setEditorCaret(fxInput, 3)
    fortuneCore.handleGlobalKeyDown(ctx, cellInput, fxInput, makeKeyEvent({ key: 'F4', code: 'F4', keyCode: 115 }), {}, () => {}, () => {}, null)
    assert.equal(fxInput.textContent, '="A1"')

    fxInput.textContent = 'A1'
    setEditorCaret(fxInput, 2)
    fortuneCore.handleGlobalKeyDown(ctx, cellInput, fxInput, makeKeyEvent({ key: 'F4', code: 'F4', keyCode: 115 }), {}, () => {}, () => {}, null)
    assert.equal(fxInput.textContent, 'A1')

    // Case E: Alt+F4 is never intercepted by F4 cycling.
    fxInput.textContent = '=A1'
    setEditorCaret(fxInput, 3)
    const altF4 = makeKeyEvent({ key: 'F4', code: 'F4', keyCode: 115, altKey: true })
    fortuneCore.handleGlobalKeyDown(ctx, cellInput, fxInput, altF4, {}, () => {}, () => {}, null)
    assert.equal(altF4.wasPrevented, false)
    assert.equal(fxInput.textContent, '=A1')

    // Case F: React StrictMode double-invocation with the same event object cycles only once.
    fxInput.focus()
    fxInput.textContent = '=A1'
    setEditorCaret(fxInput, 3)
    const strictModeEvent = makeKeyEvent({ key: 'F4', code: 'F4', keyCode: 115 })
    fortuneCore.handleGlobalKeyDown(ctx, cellInput, fxInput, strictModeEvent, {}, () => {}, () => {}, null)
    fortuneCore.handleGlobalKeyDown(ctx, cellInput, fxInput, strictModeEvent, {}, () => {}, () => {}, null)
    assert.equal(fxInput.textContent, '=$A$1', 'duplicate invocation for same event must cycle only once')

    cellInput.remove()
    fxInput.remove()
  })

  // 6. Zoom reset applies 100% and closes dropdown both when closed AND when already open.
  test('triggerFortuneZoom zoomReset applies 100% and closes dropdown when closed or already open', () => {
    const shell = document.createElement('div')
    const zoomContainer = document.createElement('aside')
    zoomContainer.className = 'fortune-zoom-container'
    const zoomOutBtn = document.createElement('div')
    zoomOutBtn.className = 'fortune-zoom-button'
    zoomOutBtn.setAttribute('role', 'button')
    const zoomInBtn = document.createElement('div')
    zoomInBtn.className = 'fortune-zoom-button'
    zoomInBtn.setAttribute('role', 'button')
    const ratioWrap = document.createElement('div')
    ratioWrap.className = 'fortune-zoom-ratio'
    const ratioCurrent = document.createElement('div')
    ratioCurrent.className = 'fortune-zoom-ratio-current fortune-zoom-button'

    let currentZoom = 150
    let menuEl = null

    const renderMenu = () => {
      if (menuEl) return
      menuEl = document.createElement('div')
      menuEl.className = 'fortune-zoom-ratio-menu'
      for (const pct of [50, 100, 150]) {
        const item = document.createElement('div')
        item.className = 'fortune-zoom-ratio-item'
        item.textContent = `${pct}%`
        item.addEventListener('click', () => {
          currentZoom = pct
          ratioCurrent.textContent = `${pct}%`
        })
        menuEl.appendChild(item)
      }
      ratioWrap.appendChild(menuEl)
    }
    const closeMenu = () => {
      if (!menuEl) return
      menuEl.remove()
      menuEl = null
    }

    // Mirrors Fortune's ZoomControl + useOutsideClick(menuRef, () => setRadioMenuOpen(false)).
    ratioCurrent.addEventListener('click', () => {
      renderMenu()
    })
    const onOutsideMouseDown = (e) => {
      if (menuEl && !menuEl.contains(e.target)) {
        closeMenu()
      }
    }
    document.addEventListener('mousedown', onOutsideMouseDown)

    zoomOutBtn.addEventListener('click', () => { currentZoom -= 10 })
    zoomInBtn.addEventListener('click', () => { currentZoom += 10 })
    ratioWrap.appendChild(ratioCurrent)
    zoomContainer.append(zoomOutBtn, ratioWrap, zoomInBtn)
    shell.appendChild(zoomContainer)
    document.body.appendChild(shell)

    try {
      // Zoom in / out step buttons.
      triggerFortuneZoom(shell, 'zoomIn')
      assert.equal(currentZoom, 160)
      triggerFortuneZoom(shell, 'zoomOut')
      assert.equal(currentZoom, 150)

      // Reset while zoom menu is CLOSED.
      assert.equal(shell.querySelector('.fortune-zoom-ratio-menu'), null)
      triggerFortuneZoom(shell, 'zoomReset')
      assert.equal(currentZoom, 100, 'zoomReset from closed menu must set 100%')
      assert.equal(shell.querySelector('.fortune-zoom-ratio-menu'), null, 'zoomReset must leave zoom menu closed')

      // Reset while zoom menu is ALREADY OPEN.
      currentZoom = 150
      renderMenu()
      assert.ok(shell.querySelector('.fortune-zoom-ratio-menu'), 'zoom menu is open before reset')
      triggerFortuneZoom(shell, 'zoomReset')
      assert.equal(currentZoom, 100, 'zoomReset while menu is open must still apply 100%')
      assert.equal(shell.querySelector('.fortune-zoom-ratio-menu'), null, 'zoomReset must close the open zoom menu')
    } finally {
      document.removeEventListener('mousedown', onOutsideMouseDown)
      shell.remove()
    }
  })
} finally {
  env.cleanup()
}

if (process.exitCode) {
  console.error(`\n${passed} passed before failure`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
