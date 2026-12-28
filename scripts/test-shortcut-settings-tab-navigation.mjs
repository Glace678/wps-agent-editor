// Regression test for ShortcutSettingsPanel Tab / Shift+Tab navigation using React 18 + JSDOM.
//
// Verifies:
// 1. Bare Tab on a recording input stops recording, does not call preventDefault(),
//    and leaves localStorage shortcut overrides untouched.
// 2. Holding Shift first (latching Shift) followed by Shift+Tab also releases focus
//    navigation without calling preventDefault() or mutating overrides.
// 3. Escape cancels recording (preventDefault=true) without closing a parent modal.
// 4. Valid chords like Ctrl+Shift+K still record and persist to localStorage.
// 5. Modified Tab chords like Ctrl+Tab are still intercepted by the recorder.

import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { ShortcutSettingsPanel } from '../src/components/shortcuts/ShortcutSettingsPanel.tsx'
import { useModalDialog } from '../src/lib/use-modal-dialog.ts'

const OVERRIDES_KEY = 'office-shortcut-overrides'

async function withPanelDom(fn) {
  const dom = new JSDOM(
    '<!doctype html><html><body><button id="trigger" type="button">Open</button><div id="root"></div></body></html>',
    { url: 'http://localhost/' },
  )

  dom.window.HTMLElement.prototype.attachEvent = () => {}
  dom.window.HTMLElement.prototype.detachEvent = () => {}
  dom.window.HTMLElement.prototype.checkVisibility = () => true

  const keys = [
    'window',
    'document',
    'navigator',
    'localStorage',
    'Element',
    'HTMLElement',
    'Node',
    'Event',
    'CustomEvent',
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
    CustomEvent: dom.window.CustomEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    requestAnimationFrame: (cb) => dom.window.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id) => dom.window.clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const rootEl = dom.window.document.getElementById('root')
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
    await fn({ dom, root, unmount })
  } finally {
    await unmount()
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
    dom.window.close()
  }
}

function ModalHost({ onClose }) {
  const ref = useModalDialog({ onClose, initialFocus: 'first' })
  return createElement(
    'section',
    { ref, tabIndex: -1, role: 'dialog', 'aria-modal': 'true' },
    createElement(ShortcutSettingsPanel, { onClose }),
  )
}

async function main() {
  await withPanelDom(async ({ dom, root }) => {
    let closeCalls = 0
    await act(async () => {
      root.render(createElement(ModalHost, { onClose: () => { closeCalls += 1 } }))
    })

    const doc = dom.window.document
    const recorders = Array.from(doc.querySelectorAll('input[data-shortcut-recorder]'))
    assert.ok(recorders.length >= 2, 'expected at least 2 shortcut recorder inputs')

    const first = recorders[0]
    const second = recorders[1]
    const initialFirstValue = first.value
    const initialSecondValue = second.value

    // 1. Bare Tab releases focus navigation and does not modify overrides.
    await act(async () => {
      first.focus()
    })
    assert.equal(first.getAttribute('data-recording'), 'true', 'focus enters recording mode')

    let tabEvent
    await act(async () => {
      tabEvent = new dom.window.KeyboardEvent('keydown', {
        key: 'Tab',
        bubbles: true,
        cancelable: true,
      })
      first.dispatchEvent(tabEvent)
    })
    assert.equal(tabEvent.defaultPrevented, false, 'bare Tab must not call preventDefault()')
    assert.equal(first.getAttribute('data-recording'), 'false', 'bare Tab stops recording')
    assert.equal(first.value, initialFirstValue, 'bare Tab preserves existing shortcut value')
    assert.equal(dom.window.localStorage.getItem(OVERRIDES_KEY), null, 'bare Tab must not write overrides')

    // 2. Pressing Shift first (latching Shift) then Shift+Tab releases focus navigation cleanly.
    await act(async () => {
      second.focus()
    })
    assert.equal(second.getAttribute('data-recording'), 'true')

    await act(async () => {
      const shiftDown = new dom.window.KeyboardEvent('keydown', {
        key: 'Shift',
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      })
      second.dispatchEvent(shiftDown)
    })
    assert.equal(second.value, 'Shift', 'holding Shift shows latched draft modifier')

    let shiftTabEvent
    await act(async () => {
      shiftTabEvent = new dom.window.KeyboardEvent('keydown', {
        key: 'Tab',
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      })
      second.dispatchEvent(shiftTabEvent)
    })
    assert.equal(shiftTabEvent.defaultPrevented, false, 'Shift+Tab must not call preventDefault()')
    assert.equal(second.getAttribute('data-recording'), 'false', 'Shift+Tab stops recording and clears latched Shift')
    assert.equal(second.value, initialSecondValue, 'Shift+Tab restores original shortcut display')
    assert.equal(dom.window.localStorage.getItem(OVERRIDES_KEY), null, 'Shift+Tab must not write overrides')

    // 3. Escape cancels recording without closing the modal.
    await act(async () => {
      first.focus()
    })
    assert.equal(first.getAttribute('data-recording'), 'true')
    let escEvent
    await act(async () => {
      escEvent = new dom.window.KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      })
      first.dispatchEvent(escEvent)
    })
    assert.equal(escEvent.defaultPrevented, true, 'Escape should be handled by recorder')
    assert.equal(first.getAttribute('data-recording'), 'false', 'Escape cancels recording')
    assert.equal(closeCalls, 0, 'Escape while recording must not close parent modal')

    // 4. Modified Tab (Ctrl+Tab) is still intercepted by the recorder (not treated as focus nav).
    await act(async () => {
      first.focus()
    })
    let ctrlTabEvent
    await act(async () => {
      ctrlTabEvent = new dom.window.KeyboardEvent('keydown', {
        key: 'Tab',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
      first.dispatchEvent(ctrlTabEvent)
    })
    assert.equal(ctrlTabEvent.defaultPrevented, true, 'Ctrl+Tab should still be intercepted by recorder')

    // 5. Valid chord (Ctrl+Shift+K) still records and persists to localStorage.
    await act(async () => {
      first.focus()
    })
    let validChordEvent
    await act(async () => {
      validChordEvent = new dom.window.KeyboardEvent('keydown', {
        key: 'K',
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      })
      first.dispatchEvent(validChordEvent)
    })
    assert.equal(validChordEvent.defaultPrevented, true, 'Ctrl+Shift+K should be handled by recorder')
    assert.equal(first.value, 'Ctrl+Shift+K', 'Ctrl+Shift+K updates input value')
    const savedRaw = dom.window.localStorage.getItem(OVERRIDES_KEY)
    assert.ok(savedRaw, 'valid chord persists to localStorage')
    const savedOverrides = JSON.parse(savedRaw)
    assert.equal(Object.values(savedOverrides).includes('Ctrl+Shift+K'), true, 'localStorage stores Ctrl+Shift+K')
  })

  console.log('All ShortcutSettingsPanel Tab navigation checks passed.')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
