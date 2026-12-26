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
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { useModalDialog } from '../src/lib/use-modal-dialog.ts'

async function withModalDom({ supportsCheckVisibility = true } = {}, fn) {
  const dom = new JSDOM(
    '<!doctype html><html><body><button id="trigger" type="button">Open</button><div id="root"></div></body></html>',
    { url: 'http://localhost/' },
  )

  let offsetParentReads = 0
  const focusCalls = new WeakMap()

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
    'Element',
    'HTMLElement',
    'Node',
    'Event',
    'KeyboardEvent',
    'IS_REACT_ACT_ENVIRONMENT',
  ]
  const saved = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const overrides = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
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

async function main() {
  await testCheckVisibilityPath()
  await testFallbackWithoutCheckVisibility()
  await testEmptyModalAndDetachedTrigger()
  console.log('All modal dialog focus checks passed.')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
