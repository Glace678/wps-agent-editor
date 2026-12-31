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
import { __resetImeCompositionStateForTests, ensureImeCompositionTracking } from '../src/lib/ime.ts'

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

    // 6. IME composing and 50ms post-compositionend grace window do not mutate bindings or cancel recording.
    dom.window.localStorage.removeItem(OVERRIDES_KEY)
    ensureImeCompositionTracking(doc)
    __resetImeCompositionStateForTests(doc)

    await act(async () => {
      second.focus()
    })
    assert.equal(second.getAttribute('data-recording'), 'true')

    const dispatchComposingKey = async (key, extra = {}) => {
      let ev
      await act(async () => {
        ev = new dom.window.KeyboardEvent('keydown', {
          key,
          bubbles: true,
          cancelable: true,
          isComposing: extra.isComposing ?? false,
          ctrlKey: extra.ctrlKey ?? false,
          metaKey: extra.metaKey ?? false,
        })
        if (typeof extra.keyCode === 'number') {
          Object.defineProperty(ev, 'keyCode', { value: extra.keyCode })
        }
        second.dispatchEvent(ev)
      })
      return ev
    }

    // Active composition via isComposing: true / keyCode: 229
    await dispatchComposingKey('Enter', { isComposing: true, keyCode: 229 })
    await dispatchComposingKey('a', { isComposing: true, keyCode: 229 })
    await dispatchComposingKey('Escape', { isComposing: true, keyCode: 229 })
    assert.equal(second.getAttribute('data-recording'), 'true', 'IME composing keys must not cancel recording')
    assert.equal(second.value, initialSecondValue, 'IME composing keys must not overwrite shortcut display')
    assert.equal(dom.window.localStorage.getItem(OVERRIDES_KEY), null, 'IME composing keys must not write overrides')

    // compositionstart -> compositionend + 50ms Safari/WKWebView grace window
    const endAt = 1_700_000_000_000
    const origDateNow = Date.now
    try {
      Date.now = () => endAt
      await act(async () => {
        second.dispatchEvent(new dom.window.Event('compositionstart', { bubbles: true }))
      })
      await dispatchComposingKey('a', { isComposing: false, keyCode: 65 })
      await dispatchComposingKey('Enter', { isComposing: false, keyCode: 13 })
      await act(async () => {
        second.dispatchEvent(new dom.window.Event('compositionend', { bubbles: true }))
      })
      Date.now = () => endAt + 20
      await dispatchComposingKey('Enter', { isComposing: false, keyCode: 13 })
      await dispatchComposingKey('Escape', { isComposing: false, keyCode: 27 })
      await dispatchComposingKey('Tab', { isComposing: false, keyCode: 9 })
      assert.equal(second.getAttribute('data-recording'), 'true', 'grace-window Enter/Escape/Tab must not cancel recording')
      assert.equal(second.value, initialSecondValue, 'grace-window keys must not overwrite shortcut display')
      assert.equal(dom.window.localStorage.getItem(OVERRIDES_KEY), null, 'grace-window keys must not write overrides')
    } finally {
      Date.now = origDateNow
      __resetImeCompositionStateForTests(doc)
    }

    // 7. Non-macOS Ctrl+Space is rejected with an inline alert hint and does not mutate overrides.
    await act(async () => {
      second.focus()
    })
    await act(async () => {
      second.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
        key: ' ',
        code: 'Space',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }))
    })
    assert.equal(second.getAttribute('aria-invalid'), 'true', 'Ctrl+Space on non-macOS sets aria-invalid')
    const alertEl = second.parentElement?.querySelector('[role="alert"]')
    assert.ok(alertEl && alertEl.textContent && alertEl.textContent.includes('Ctrl+Space'), 'Ctrl+Space shows reserved IME alert')
    assert.equal(dom.window.localStorage.getItem(OVERRIDES_KEY), null, 'Ctrl+Space must not write overrides')

    // 8. Releasing Control (keyup) clears latchedModifiers so subsequent Tab releases focus and 'a' is not Ctrl+A.
    await act(async () => {
      second.focus()
    })
    await act(async () => {
      second.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
        key: 'Control',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }))
    })
    assert.equal(second.value, 'Ctrl', 'holding Control shows latched Ctrl draft')

    await act(async () => {
      second.dispatchEvent(new dom.window.KeyboardEvent('keyup', {
        key: 'Control',
        ctrlKey: false,
        bubbles: true,
        cancelable: true,
      }))
    })
    assert.equal(second.value, initialSecondValue, 'releasing Control clears latched Ctrl draft')

    let postReleaseTab
    await act(async () => {
      postReleaseTab = new dom.window.KeyboardEvent('keydown', {
        key: 'Tab',
        bubbles: true,
        cancelable: true,
      })
      second.dispatchEvent(postReleaseTab)
    })
    assert.equal(postReleaseTab.defaultPrevented, false, 'Tab after Control keyup must not be blocked by sticky Ctrl')
    assert.equal(second.getAttribute('data-recording'), 'false', 'Tab after Control keyup stops recording')

    // Re-focus, press Control then keyup Control, then press 'a': must NOT record as Ctrl+A.
    await act(async () => {
      second.focus()
    })
    await act(async () => {
      second.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
        key: 'Control',
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }))
      second.dispatchEvent(new dom.window.KeyboardEvent('keyup', {
        key: 'Control',
        ctrlKey: false,
        bubbles: true,
        cancelable: true,
      }))
      second.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
        key: 'a',
        bubbles: true,
        cancelable: true,
      }))
    })
    assert.notEqual(second.value, 'Ctrl+A', 'pressing a after Control keyup must not stick as Ctrl+A')
  })

  // 9. macOS platform: Meta keyup clears latched Cmd and search filter matches macOS symbols like ⌘S.
  await withPanelDom(async ({ dom, root }) => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
    })

    await act(async () => {
      root.render(createElement(ShortcutSettingsPanel, {}))
    })

    const doc = dom.window.document
    const filterInput = doc.querySelector('[data-testid="shortcut-settings-filter"]')
    assert.ok(filterInput, 'search filter input should exist')

    // Set filter to "⌘S" via React's native input value setter + input event
    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
      dom.window.HTMLInputElement.prototype,
      'value',
    ).set
    await act(async () => {
      nativeInputValueSetter.call(filterInput, '⌘S')
      filterInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    const saveRow = doc.querySelector('tr[data-shortcut-id="file.save"]')
    assert.ok(saveRow, 'searching "⌘S" on macOS must match file.save row')

    // Clear filter and verify Meta keydown -> keyup -> Tab does not stick
    await act(async () => {
      nativeInputValueSetter.call(filterInput, '')
      filterInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    const recorder = doc.querySelector('[data-testid="shortcut-recorder-file.save"]')
    assert.ok(recorder, 'file.save recorder should exist')
    await act(async () => {
      recorder.focus()
    })
    await act(async () => {
      recorder.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
        key: 'Meta',
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }))
    })
    assert.equal(recorder.value, '⌘', 'holding Meta on macOS shows ⌘ draft')
    await act(async () => {
      recorder.dispatchEvent(new dom.window.KeyboardEvent('keyup', {
        key: 'Meta',
        metaKey: false,
        bubbles: true,
        cancelable: true,
      }))
    })
    let tabAfterMeta
    await act(async () => {
      tabAfterMeta = new dom.window.KeyboardEvent('keydown', {
        key: 'Tab',
        bubbles: true,
        cancelable: true,
      })
      recorder.dispatchEvent(tabAfterMeta)
    })
    assert.equal(tabAfterMeta.defaultPrevented, false, 'Tab after Meta keyup on macOS must not be blocked')
  })

  console.log('All ShortcutSettingsPanel Tab navigation checks passed.')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
