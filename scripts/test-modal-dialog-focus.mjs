// Regression test for src/lib/use-modal-dialog.ts using real React 18 + JSDOM.
//
// Verifies:
// 1. Zero offsetParent reads across 10 Tab cycles in a 50-control modal.
// 2. Visible position: fixed controls remain focusable in Tab cycling.
// 3. Hidden / inert / display:none / visibility:hidden controls are excluded.
// 4. Initial modal focus, empty-modal Tab fallback, and unmount focus restoration
//    all pass { preventScroll: true }.
// 5. Fallback ancestor-walk path works when Element.prototype.checkVisibility is absent.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { useModalDialog } from '../src/lib/use-modal-dialog.ts'
import { WordInsertTableDialog } from '../src/lightweight-office/components/WordInsertTableDialog.tsx'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function withModalDom({ supportsCheckVisibility = true } = {}, fn) {
  const dom = new JSDOM(
    '<!doctype html><html><body><button id="trigger" type="button">Open</button><div id="root"></div></body></html>',
    { url: 'http://localhost/' },
  )

  let offsetParentReads = 0
  const focusCalls = new WeakMap()

  // React 18 checks `'oninput' in document` at module load time (before JSDOM
  // is created per test); provide no-op IE8 fallbacks so controlled inputs in
  // real dialog components do not log spurious attachEvent/detachEvent errors.
  dom.window.HTMLElement.prototype.attachEvent = () => {}
  dom.window.HTMLElement.prototype.detachEvent = () => {}

  const origFocus = dom.window.HTMLElement.prototype.focus
  dom.window.HTMLElement.prototype.focus = function focus(options) {
    const calls = focusCalls.get(this) ?? []
    calls.push(options)
    focusCalls.set(this, calls)
    return origFocus.call(this, options)
  }

  Object.defineProperty(dom.window.HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get() {
      offsetParentReads += 1
      return null
    },
  })

  if (supportsCheckVisibility) {
    dom.window.HTMLElement.prototype.checkVisibility = function checkVisibility(opts = {}) {
      let node = this
      while (node && node.nodeType === 1) {
        if (node.hasAttribute('hidden')) return false
        const style = dom.window.getComputedStyle(node)
        if (style.display === 'none') return false
        if (opts.checkVisibilityCSS && style.visibility === 'hidden') return false
        node = node.parentElement
      }
      return true
    }
  } else {
    delete dom.window.HTMLElement.prototype.checkVisibility
  }

  const keys = [
    'window',
    'document',
    'navigator',
    'localStorage',
    'Element',
    'HTMLElement',
    'Node',
    'Event',
    'KeyboardEvent',
    'requestAnimationFrame',
    'cancelAnimationFrame',
    'IS_REACT_ACT_ENVIRONMENT',
  ]
  const saved = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const overrides = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    requestAnimationFrame: (cb) => dom.window.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id) => dom.window.clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const rootEl = dom.window.document.getElementById('root')
  const triggerBtn = dom.window.document.getElementById('trigger')
  triggerBtn.focus()
  focusCalls.set(triggerBtn, [])

  const root = createRoot(rootEl)
  let unmounted = false

  const unmount = async () => {
    if (!unmounted) {
      unmounted = true
      await act(async () => {
        root.unmount()
      })
    }
  }

  try {
    await fn({
      dom,
      root,
      triggerBtn,
      unmount,
      getOffsetParentReads: () => offsetParentReads,
      getFocusCalls: (el) => focusCalls.get(el) ?? [],
    })
  } finally {
    await unmount()
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
    dom.window.close()
  }
}

function FiftyControlModal({ options = {}, includeVisHidden = false }) {
  const ref = useModalDialog(options)
  const normalButtons = Array.from({ length: 46 }, (_, i) =>
    createElement('button', { key: `btn-${i}`, id: `btn-${i}`, type: 'button' }, `Btn ${i}`),
  )
  return createElement(
    'div',
    { ref, id: 'modal', role: 'dialog', 'aria-modal': 'true', tabIndex: -1 },
    ...normalButtons,
    createElement(
      'button',
      { id: 'btn-fixed', type: 'button', style: { position: 'fixed' } },
      'Fixed',
    ),
    createElement('button', { id: 'btn-hidden', type: 'button', hidden: true }, 'Hidden'),
    createElement(
      'div',
      { id: 'inert-wrapper', inert: '' },
      createElement('button', { id: 'btn-inert', type: 'button' }, 'Inert'),
    ),
    createElement(
      'div',
      { id: 'display-none-wrapper', style: { display: 'none' } },
      createElement('button', { id: 'btn-display-none', type: 'button' }, 'None'),
    ),
    includeVisHidden &&
      createElement(
        'button',
        { id: 'btn-vis-hidden', type: 'button', style: { visibility: 'hidden' } },
        'VisHidden',
      ),
  )
}

function EmptyModal({ options = {} }) {
  const ref = useModalDialog(options)
  return createElement('div', {
    ref,
    id: 'empty-modal',
    role: 'dialog',
    'aria-modal': 'true',
    tabIndex: -1,
  })
}

async function testCheckVisibilityPath() {
  await withModalDom({ supportsCheckVisibility: true }, async (h) => {
    await act(async () => {
      h.root.render(createElement(FiftyControlModal))
    })

    const modal = h.dom.window.document.getElementById('modal')
    const firstBtn = h.dom.window.document.getElementById('btn-0')
    const fixedBtn = h.dom.window.document.getElementById('btn-fixed')
    const hiddenBtn = h.dom.window.document.getElementById('btn-hidden')
    const inertBtn = h.dom.window.document.getElementById('btn-inert')
    const displayNoneBtn = h.dom.window.document.getElementById('btn-display-none')

    assert.equal(modal.querySelectorAll('button').length, 50)
    assert.deepEqual(
      h.getFocusCalls(modal)[0],
      { preventScroll: true },
      'initial container.focus() should pass { preventScroll: true }',
    )

    firstBtn.focus()
    for (let i = 0; i < 10; i += 1) {
      if (i % 2 === 0) {
        const ev = new h.dom.window.KeyboardEvent('keydown', {
          key: 'Tab',
          shiftKey: true,
          bubbles: true,
          cancelable: true,
        })
        firstBtn.dispatchEvent(ev)
        assert.equal(ev.defaultPrevented, true, `Shift+Tab #${i + 1} should wrap focus`)
        assert.equal(
          h.dom.window.document.activeElement,
          fixedBtn,
          'Shift+Tab from firstBtn should focus visible position:fixed button',
        )
      } else {
        const ev = new h.dom.window.KeyboardEvent('keydown', {
          key: 'Tab',
          shiftKey: false,
          bubbles: true,
          cancelable: true,
        })
        fixedBtn.dispatchEvent(ev)
        assert.equal(ev.defaultPrevented, true, `Tab #${i + 1} should wrap focus`)
        assert.equal(
          h.dom.window.document.activeElement,
          firstBtn,
          'Tab from fixedBtn should wrap to firstBtn',
        )
      }
    }

    assert.equal(h.getFocusCalls(hiddenBtn).length, 0, 'hidden button must never receive focus')
    assert.equal(h.getFocusCalls(inertBtn).length, 0, 'inert button must never receive focus')
    assert.equal(h.getFocusCalls(displayNoneBtn).length, 0, 'display:none button must never receive focus')
    assert.equal(h.getOffsetParentReads(), 0, 'expected 0 offsetParent reads across 10 Tabs')

    await h.unmount()
    assert.equal(h.getFocusCalls(h.triggerBtn).length, 1, 'unmount should restore focus to trigger')
    assert.deepEqual(
      h.getFocusCalls(h.triggerBtn)[0],
      { preventScroll: true },
      'unmount previouslyFocused.focus() should pass { preventScroll: true }',
    )
  })
}

async function testFallbackWithoutCheckVisibility() {
  await withModalDom({ supportsCheckVisibility: false }, async (h) => {
    await act(async () => {
      h.root.render(
        createElement(FiftyControlModal, {
          options: { initialFocus: 'first' },
          includeVisHidden: true,
        }),
      )
    })

    const firstBtn = h.dom.window.document.getElementById('btn-0')
    const fixedBtn = h.dom.window.document.getElementById('btn-fixed')
    const hiddenBtn = h.dom.window.document.getElementById('btn-hidden')
    const visHiddenBtn = h.dom.window.document.getElementById('btn-vis-hidden')

    assert.equal(h.dom.window.document.activeElement, firstBtn, 'initialFocus=first focuses first visible control')
    assert.deepEqual(
      h.getFocusCalls(firstBtn)[0],
      { preventScroll: true },
      'initialFocus=first should pass { preventScroll: true }',
    )

    const ev = new h.dom.window.KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    })
    firstBtn.dispatchEvent(ev)
    assert.equal(ev.defaultPrevented, true, 'Shift+Tab should wrap in fallback mode')
    assert.equal(h.dom.window.document.activeElement, fixedBtn, 'fallback Shift+Tab focuses position:fixed button')
    assert.equal(h.getFocusCalls(hiddenBtn).length, 0, 'hidden button excluded in fallback mode')
    assert.equal(h.getFocusCalls(visHiddenBtn).length, 0, 'visibility:hidden button excluded in fallback mode')
    assert.equal(h.getOffsetParentReads(), 0, 'expected 0 offsetParent reads in fallback mode')

    await h.unmount()
    assert.deepEqual(h.getFocusCalls(h.triggerBtn)[0], { preventScroll: true })
  })
}

async function testEmptyModalAndDetachedTrigger() {
  await withModalDom({ supportsCheckVisibility: true }, async (h) => {
    await act(async () => {
      h.root.render(createElement(EmptyModal))
    })

    const emptyModal = h.dom.window.document.getElementById('empty-modal')
    const ev = new h.dom.window.KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    })
    emptyModal.dispatchEvent(ev)
    assert.equal(ev.defaultPrevented, true, 'Tab in empty modal prevents default')
    assert.equal(h.getFocusCalls(emptyModal).length, 2, 'container.focus called on mount and empty Tab')
    assert.deepEqual(
      h.getFocusCalls(emptyModal)[1],
      { preventScroll: true },
      'empty-modal Tab fallback container.focus() should pass { preventScroll: true }',
    )

    h.triggerBtn.remove()
    await h.unmount()
    assert.equal(h.getFocusCalls(h.triggerBtn).length, 0, 'detached previouslyFocused must not be focused on unmount')
    assert.equal(h.getOffsetParentReads(), 0, 'expected 0 offsetParent reads in empty modal')
  })
}

async function testReactiveOpenAndCloseOnEsc() {
  function ToggleModal({ open, closeOnEsc, onClose }) {
    const ref = useModalDialog({ open, closeOnEsc, onClose })
    if (!open) return null
    return createElement(
      'div',
      { ref, id: 'toggle-modal', role: 'dialog', 'aria-modal': 'true', tabIndex: -1 },
      createElement('button', { id: 'toggle-ok', type: 'button' }, 'OK'),
    )
  }

  await withModalDom({ supportsCheckVisibility: true }, async (h) => {
    let closeCalls = 0
    const onClose = () => { closeCalls += 1 }

    await act(async () => {
      h.root.render(createElement(ToggleModal, { open: false, closeOnEsc: true, onClose }))
    })
    assert.equal(h.dom.window.document.activeElement, h.triggerBtn)

    h.dom.window.document.body.dispatchEvent(
      new h.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    )
    assert.equal(closeCalls, 0, 'closed modal must not react to Escape')

    await act(async () => {
      h.root.render(createElement(ToggleModal, { open: true, closeOnEsc: false, onClose }))
    })
    const modal = h.dom.window.document.getElementById('toggle-modal')
    assert.equal(h.dom.window.document.activeElement, modal, 'opening modal focuses container')
    assert.deepEqual(h.getFocusCalls(modal)[0], { preventScroll: true })

    // closeOnEsc=false blocks Escape
    h.dom.window.document.body.dispatchEvent(
      new h.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    )
    assert.equal(closeCalls, 0, 'closeOnEsc=false must block Escape')

    // Flip closeOnEsc=true while still open: Escape on document.body now works
    await act(async () => {
      h.root.render(createElement(ToggleModal, { open: true, closeOnEsc: true, onClose }))
    })
    h.dom.window.document.body.dispatchEvent(
      new h.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    )
    assert.equal(closeCalls, 1, 'reactive closeOnEsc=true allows document-level Escape')

    // Close via open=false restores focus to triggerBtn with preventScroll
    await act(async () => {
      h.root.render(createElement(ToggleModal, { open: false, closeOnEsc: true, onClose }))
    })
    assert.equal(h.dom.window.document.activeElement, h.triggerBtn)
    assert.deepEqual(h.getFocusCalls(h.triggerBtn)[0], { preventScroll: true })

    // Re-open cycle focuses modal again
    await act(async () => {
      h.root.render(createElement(ToggleModal, { open: true, closeOnEsc: true, onClose }))
    })
    const reopenedModal = h.dom.window.document.getElementById('toggle-modal')
    assert.equal(h.dom.window.document.activeElement, reopenedModal)
    assert.equal(h.getOffsetParentReads(), 0)
  })
}

async function testEscapeGuardsImePopoverAndShortcutRecorder() {
  function GuardedModal({ onClose }) {
    const ref = useModalDialog({ onClose })
    return createElement(
      'div',
      { ref, id: 'guarded-modal', role: 'dialog', 'aria-modal': 'true', tabIndex: -1 },
      createElement('button', { id: 'modal-action', type: 'button' }, 'Action'),
      createElement(
        'div',
        { 'data-shortcut-recorder': 'true' },
        createElement('button', { id: 'recorder-btn', type: 'button' }, 'Record'),
      ),
    )
  }

  await withModalDom({ supportsCheckVisibility: true }, async (h) => {
    let closeCalls = 0
    await act(async () => {
      h.root.render(createElement(GuardedModal, { onClose: () => { closeCalls += 1 } }))
    })

    const actionBtn = h.dom.window.document.getElementById('modal-action')
    const recorderBtn = h.dom.window.document.getElementById('recorder-btn')
    actionBtn.focus()

    // 1. IME isComposing=true guard
    actionBtn.dispatchEvent(
      new h.dom.window.KeyboardEvent('keydown', {
        key: 'Escape',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    )
    assert.equal(closeCalls, 0, 'Escape during IME isComposing must not close modal')

    // 2. IME keyCode=229 guard
    actionBtn.dispatchEvent(
      new h.dom.window.KeyboardEvent('keydown', {
        key: 'Escape',
        keyCode: 229,
        bubbles: true,
        cancelable: true,
      }),
    )
    assert.equal(closeCalls, 0, 'Escape with IME keyCode=229 must not close modal')

    // 3. Shortcut recorder target guard
    recorderBtn.dispatchEvent(
      new h.dom.window.KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    )
    assert.equal(closeCalls, 0, 'Escape inside [data-shortcut-recorder] must not close modal')

    // 4. Capture-phase popover listener calling preventDefault() takes precedence
    let popoverClosed = false
    const popoverCaptureListener = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        popoverClosed = true
      }
    }
    h.dom.window.document.addEventListener('keydown', popoverCaptureListener, true)
    actionBtn.dispatchEvent(
      new h.dom.window.KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    )
    h.dom.window.document.removeEventListener('keydown', popoverCaptureListener, true)
    assert.equal(popoverClosed, true, 'nested popover capture listener should handle Escape first')
    assert.equal(closeCalls, 0, 'parent modal must not close when event.defaultPrevented is true')

    // 5. Normal Escape closes modal
    actionBtn.dispatchEvent(
      new h.dom.window.KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    )
    assert.equal(closeCalls, 1, 'unblocked Escape should close modal')
    assert.equal(h.getOffsetParentReads(), 0)
  })
}

async function testNestedModalStack() {
  function StackModal({ id, buttonId, onClose, children }) {
    const ref = useModalDialog({ onClose })
    return createElement(
      'div',
      { ref, id, role: 'dialog', 'aria-modal': 'true', tabIndex: -1 },
      createElement('button', { id: buttonId, type: 'button' }, buttonId),
      children,
    )
  }

  await withModalDom({ supportsCheckVisibility: true }, async (h) => {
    let outerCloses = 0
    let innerCloses = 0

    // Open outer modal first
    await act(async () => {
      h.root.render(
        createElement(StackModal, {
          id: 'outer-modal',
          buttonId: 'outer-btn',
          onClose: () => { outerCloses += 1 },
        }),
      )
    })

    // Then open inner modal on top of outer modal
    await act(async () => {
      h.root.render(
        createElement(
          StackModal,
          { id: 'outer-modal', buttonId: 'outer-btn', onClose: () => { outerCloses += 1 } },
          createElement(StackModal, {
            id: 'inner-modal',
            buttonId: 'inner-btn',
            onClose: () => { innerCloses += 1 },
          }),
        ),
      )
    })

    const outerBtn = h.dom.window.document.getElementById('outer-btn')
    const innerBtn = h.dom.window.document.getElementById('inner-btn')

    // Tab wraps within inner modal only
    innerBtn.focus()
    const tabEv = new h.dom.window.KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    })
    innerBtn.dispatchEvent(tabEv)
    assert.equal(tabEv.defaultPrevented, true)
    assert.equal(
      h.dom.window.document.activeElement?.id,
      'inner-btn',
      'Tab stays trapped in top-most modal',
    )

    // Escape closes only inner modal
    h.dom.window.document.body.dispatchEvent(
      new h.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    )
    assert.equal(innerCloses, 1, 'Escape should close top-most modal')
    assert.equal(outerCloses, 0, 'Escape must not close underlying modal')

    // Unmount inner modal; outer modal becomes top-most again
    await act(async () => {
      h.root.render(
        createElement(StackModal, {
          id: 'outer-modal',
          buttonId: 'outer-btn',
          onClose: () => { outerCloses += 1 },
        }),
      )
    })
    outerBtn.focus()
    h.dom.window.document.body.dispatchEvent(
      new h.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    )
    assert.equal(outerCloses, 1, 'Escape closes outer modal after inner modal unmounts')
    assert.equal(h.getOffsetParentReads(), 0)
  })
}

async function testWordInsertTableDialogEnterOnCancel() {
  await withModalDom({ supportsCheckVisibility: true }, async (h) => {
    let insertCalls = 0
    let closeCalls = 0

    await act(async () => {
      h.root.render(
        createElement(WordInsertTableDialog, {
          open: true,
          onInsert: () => { insertCalls += 1 },
          onClose: () => { closeCalls += 1 },
        }),
      )
    })

    const dialog = h.dom.window.document.querySelector('[role="dialog"][aria-modal="true"]')
    assert.ok(dialog, 'WordInsertTableDialog should render role=dialog aria-modal=true')
    assert.equal(dialog.getAttribute('tabindex'), '-1')

    const buttons = Array.from(dialog.querySelectorAll('button'))
    const cancelBtn = buttons[buttons.length - 1]
    assert.ok(cancelBtn, 'Cancel button should exist')

    // Pressing Enter while Cancel has focus must NOT invoke handleConfirm/onInsert
    cancelBtn.focus()
    const cancelEnter = new h.dom.window.KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    })
    cancelBtn.dispatchEvent(cancelEnter)
    assert.equal(cancelEnter.defaultPrevented, false, 'Enter on Cancel button must not be hijacked')
    assert.equal(insertCalls, 0, 'Enter on Cancel button must not call onInsert')

    // Clicking Cancel closes without calling onInsert
    await act(async () => {
      cancelBtn.click()
    })
    assert.equal(closeCalls, 1, 'Cancel click should close dialog')
    assert.equal(insertCalls, 0, 'Cancel click must not call onInsert')

    // Escape closes via useModalDialog
    dialog.dispatchEvent(
      new h.dom.window.KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    )
    assert.equal(closeCalls, 2, 'Escape should close WordInsertTableDialog via useModalDialog')

    // IME Enter on dialog container must NOT call onInsert
    dialog.dispatchEvent(
      new h.dom.window.KeyboardEvent('keydown', {
        key: 'Enter',
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    )
    assert.equal(insertCalls, 0, 'IME Enter must not call onInsert')

    // Normal Enter on dialog container (non-button target) submits
    dialog.dispatchEvent(
      new h.dom.window.KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      }),
    )
    assert.equal(insertCalls, 1, 'Enter on non-button target should call onInsert')
    assert.equal(closeCalls, 3, 'handleConfirm should also call onClose')
  })
}

async function testWordInsertTableDialogFocusRestoreControl() {
  await withModalDom({ supportsCheckVisibility: true }, async (h) => {
    const trigger = h.dom.window.document.createElement('button')
    trigger.textContent = 'Table Trigger'
    h.dom.window.document.body.appendChild(trigger)
    trigger.focus()
    assert.equal(h.dom.window.document.activeElement, trigger)

    let open = true
    const renderDialog = async (onInsertImpl) => {
      await act(async () => {
        h.root.render(
          createElement(WordInsertTableDialog, {
            open,
            onInsert: onInsertImpl,
            onClose: () => {
              open = false
            },
          }),
        )
      })
    }

    // 1. Confirm path skips restoring focus back to trigger so editor can keep focus
    await renderDialog(() => true)
    const dialog = h.dom.window.document.querySelector('[role="dialog"][aria-modal="true"]')
    assert.ok(dialog)
    const okBtn = Array.from(dialog.querySelectorAll('button')).find((btn) => btn.textContent?.trim() === '确定' || btn.textContent?.trim() === 'OK')
    assert.ok(okBtn, 'OK button should exist')
    await act(async () => {
      okBtn.click()
    })
    assert.equal(open, false)
    await renderDialog(() => true)
    assert.notEqual(
      h.dom.window.document.activeElement,
      trigger,
      'Confirming WordInsertTableDialog must not steal focus back to trigger',
    )

    // 2. Re-open and close via Cancel: focus must still restore to trigger
    trigger.focus()
    assert.equal(h.dom.window.document.activeElement, trigger)
    open = true
    await renderDialog(() => true)
    const reopenedDialog = h.dom.window.document.querySelector('[role="dialog"][aria-modal="true"]')
    assert.ok(reopenedDialog)
    const cancelBtn = Array.from(reopenedDialog.querySelectorAll('button')).at(-1)
    assert.ok(cancelBtn)
    await act(async () => {
      cancelBtn.click()
    })
    assert.equal(open, false)
    await renderDialog(() => true)
    assert.equal(
      h.dom.window.document.activeElement,
      trigger,
      'Cancelling WordInsertTableDialog must restore focus to previous trigger',
    )
  })
}

function testAllModalDialogFilesAdoptUseModalDialog() {
  const auditedFiles = [
    'src/components/agent/AgentConfigDialog.tsx',
    'src/components/agent/CollaborationConfigDialog.tsx',
    'src/components/agent/ProviderSettings.tsx',
    'src/lightweight-office/components/NotepadModal.tsx',
    'src/components/file-manager/RecentFileDialogs.tsx',
    'src/lightweight-office/components/WordInsertTableDialog.tsx',
    'src/lightweight-office/editors/PresentationEditDialog.tsx',
    'src/lightweight-office/components/SaveConfirmDialog.tsx',
    'src/components/agent/AgentChatHistory.tsx',
    'src/lightweight-office/document-shortcuts.tsx',
  ]

  for (const relPath of auditedFiles) {
    const src = fs.readFileSync(path.join(repoRoot, relPath), 'utf8')
    assert.match(src, /useModalDialog/, `${relPath} must adopt useModalDialog`)
    assert.match(src, /role="dialog"/, `${relPath} must render role="dialog"`)
    assert.match(src, /aria-modal="true"/, `${relPath} must render aria-modal="true"`)
    assert.match(src, /tabIndex=\{-1\}/, `${relPath} must set tabIndex={-1} on dialog container`)
  }

  const agentConfigSrc = fs.readFileSync(
    path.join(repoRoot, 'src/components/agent/AgentConfigDialog.tsx'),
    'utf8',
  )
  assert.match(agentConfigSrc, /createPortal\([\s\S]*document\.body\)/)
  assert.match(agentConfigSrc, /open:\s*Boolean\(agent && form\)/)
  assert.match(agentConfigSrc, /closeOnEsc:\s*!saving/)

  const saveConfirmSrc = fs.readFileSync(
    path.join(repoRoot, 'src/lightweight-office/components/SaveConfirmDialog.tsx'),
    'utf8',
  )
  assert.match(saveConfirmSrc, /useModalDialog<HTMLElement>\(\{\s*open:\s*isOpen,\s*closeOnEsc:\s*false\s*\}\)/)

  const providerSettingsSrc = fs.readFileSync(
    path.join(repoRoot, 'src/components/agent/ProviderSettings.tsx'),
    'utf8',
  )
  assert.match(
    providerSettingsSrc,
    /useModalDialog<HTMLDivElement>\(\{[\s\S]*?onClose[\s\S]*?closeOnEsc:\s*!isCustomModelMenuOpen/,
    'ProviderSettings must pass closeOnEsc: !isCustomModelMenuOpen to useModalDialog',
  )
}

async function testRadixPopperPortalEscapeAndTab() {
  function ModalWithControls({ onClose }) {
    const ref = useModalDialog({ onClose })
    return createElement(
      'div',
      { ref, id: 'radix-host-modal', role: 'dialog', 'aria-modal': 'true', tabIndex: -1 },
      createElement('button', { id: 'host-first', type: 'button' }, 'First'),
      createElement('button', { id: 'host-last', type: 'button' }, 'Last'),
    )
  }

  await withModalDom({ supportsCheckVisibility: true }, async (h) => {
    let closeCalls = 0
    await act(async () => {
      h.root.render(createElement(ModalWithControls, { onClose: () => { closeCalls += 1 } }))
    })

    const doc = h.dom.window.document
    const firstBtn = doc.getElementById('host-first')
    const lastBtn = doc.getElementById('host-last')

    // Mount a simulated Radix DropdownMenu.Portal directly under document.body
    const popperWrapper = doc.createElement('div')
    popperWrapper.setAttribute('data-radix-popper-content-wrapper', '')
    const menuContent = doc.createElement('div')
    menuContent.setAttribute('role', 'menu')
    menuContent.setAttribute('data-state', 'open')
    menuContent.tabIndex = -1
    const menuItem = doc.createElement('button')
    menuItem.id = 'radix-menu-item'
    menuItem.type = 'button'
    menuItem.setAttribute('role', 'menuitem')
    menuItem.textContent = 'gpt-4o'
    menuContent.appendChild(menuItem)
    popperWrapper.appendChild(menuContent)
    doc.body.appendChild(popperWrapper)

    // 1. Focus inside open Radix Popper: Escape must NOT close the outer modal
    menuItem.focus()
    assert.equal(doc.activeElement, menuItem)
    const escInPopper = new h.dom.window.KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    })
    menuItem.dispatchEvent(escInPopper)
    assert.equal(closeCalls, 0, 'Escape inside open Radix popper must not close outer modal')
    assert.equal(escInPopper.defaultPrevented, false, 'Escape inside open Radix popper must not be prevented by modal')

    // 2. Focus inside open Radix Popper: Tab and Shift+Tab must NOT be hijacked back into modal
    const tabInPopper = new h.dom.window.KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    })
    menuItem.dispatchEvent(tabInPopper)
    assert.equal(tabInPopper.defaultPrevented, false, 'Tab inside open Radix popper must not be intercepted by modal')
    assert.equal(doc.activeElement, menuItem, 'Tab inside open Radix popper must not pull focus to modal first control')

    const shiftTabInPopper = new h.dom.window.KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    })
    menuItem.dispatchEvent(shiftTabInPopper)
    assert.equal(shiftTabInPopper.defaultPrevented, false, 'Shift+Tab inside open Radix popper must not be intercepted')
    assert.equal(doc.activeElement, menuItem, 'Shift+Tab inside open Radix popper must not pull focus to modal last control')

    // 3. Closed Radix Popper (data-state="closed"): modal focus trap and Escape still apply
    menuContent.setAttribute('data-state', 'closed')
    const tabInClosedPopper = new h.dom.window.KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    })
    menuItem.dispatchEvent(tabInClosedPopper)
    assert.equal(tabInClosedPopper.defaultPrevented, true, 'Tab inside closed Radix popper should be trapped back into modal')
    assert.equal(doc.activeElement, firstBtn, 'Tab from closed Radix popper should focus modal first control')

    // 4. Ordinary outside element (non-popper background button): focus trap must remain strict
    const outsideBtn = doc.createElement('button')
    outsideBtn.id = 'background-outside-btn'
    outsideBtn.type = 'button'
    doc.body.appendChild(outsideBtn)
    outsideBtn.focus()
    assert.equal(doc.activeElement, outsideBtn)

    const tabOutside = new h.dom.window.KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    })
    outsideBtn.dispatchEvent(tabOutside)
    assert.equal(tabOutside.defaultPrevented, true, 'Tab on ordinary outside element must still be trapped')
    assert.equal(doc.activeElement, firstBtn, 'Tab on ordinary outside element should pull focus back to modal first control')

    outsideBtn.focus()
    const shiftTabOutside = new h.dom.window.KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    })
    outsideBtn.dispatchEvent(shiftTabOutside)
    assert.equal(shiftTabOutside.defaultPrevented, true, 'Shift+Tab on ordinary outside element must still be trapped')
    assert.equal(doc.activeElement, lastBtn, 'Shift+Tab on ordinary outside element should pull focus back to modal last control')

    // 5. After popper is removed, Escape closes the modal normally
    popperWrapper.remove()
    firstBtn.focus()
    const escAfterClose = new h.dom.window.KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    })
    firstBtn.dispatchEvent(escAfterClose)
    assert.equal(closeCalls, 1, 'Escape after Radix popper closes must close the outer modal')
    assert.equal(h.getOffsetParentReads(), 0)
  })
}

async function main() {
  await testCheckVisibilityPath()
  await testFallbackWithoutCheckVisibility()
  await testEmptyModalAndDetachedTrigger()
  await testReactiveOpenAndCloseOnEsc()
  await testEscapeGuardsImePopoverAndShortcutRecorder()
  await testNestedModalStack()
  await testWordInsertTableDialogEnterOnCancel()
  await testWordInsertTableDialogFocusRestoreControl()
  await testRadixPopperPortalEscapeAndTab()
  testAllModalDialogFilesAdoptUseModalDialog()
  console.log('All modal dialog focus checks passed.')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
