// Pure-Node regression verifier for src/lib/use-modal-dialog.ts.
// Run: node --import tsx scripts/verify-modal-dialog-focus.mjs
//
// Verifies:
// 1. Zero offsetParent reads across 10 Tab cycles in a 50-control modal.
// 2. Visible position: fixed controls remain focusable in Tab cycling.
// 3. Hidden / inert / display:none / visibility:hidden controls are excluded.
// 4. Initial modal focus, empty-modal Tab fallback, and unmount focus restoration
//    all pass { preventScroll: true }.
// 5. Fallback ancestor-walk path works when Element.prototype.checkVisibility is absent.

import assert from 'node:assert/strict'
import React from 'react'
import { useModalDialog } from '../src/lib/use-modal-dialog.ts'

let offsetParentReads = 0

class MockElement {
  constructor(tagName, options = {}) {
    this.tagName = tagName.toUpperCase()
    this.id = options.id ?? ''
    this.parentElement = null
    this.children = []
    this.isConnected = options.isConnected ?? true
    this.hidden = Boolean(options.hidden)
    this.inert = Boolean(options.inert)
    this.disabled = Boolean(options.disabled)
    this.tabIndex = options.tabIndex ?? null
    this.dataset = options.dataset ?? {}
    this.style = {
      display: options.display ?? 'block',
      visibility: options.visibility ?? 'visible',
      position: options.position ?? 'static',
    }
    this.focusCalls = []
    this._listeners = new Map()
    this._supportsCheckVisibility = options.supportsCheckVisibility ?? true
  }

  get offsetParent() {
    offsetParentReads += 1
    if (this.hidden || this.style.display === 'none' || this.style.position === 'fixed') {
      return null
    }
    let ancestor = this.parentElement
    while (ancestor) {
      if (ancestor.hidden || ancestor.style.display === 'none') return null
      ancestor = ancestor.parentElement
    }
    return this.parentElement ?? {}
  }

  appendChild(child) {
    child.parentElement = this
    this.children.push(child)
    return child
  }

  contains(target) {
    let node = target
    while (node) {
      if (node === this) return true
      node = node.parentElement
    }
    return false
  }

  matches(selector) {
    const parts = selector.split(',').map((s) => s.trim())
    for (const part of parts) {
      if (part === '[hidden]' && this.hidden) return true
      if (part === '[inert]' && this.inert) return true
      if (part === '[data-shortcut-recorder]' && this.dataset.shortcutRecorder !== undefined) return true
      if (part === 'button:not([disabled])' && this.tagName === 'BUTTON' && !this.disabled) return true
    }
    return false
  }

  closest(selector) {
    let node = this
    while (node) {
      if (node.matches(selector)) return node
      node = node.parentElement
    }
    return null
  }

  querySelectorAll(selector) {
    const results = []
    const visit = (node) => {
      for (const child of node.children) {
        if (child.matches(selector)) results.push(child)
        visit(child)
      }
    }
    visit(this)
    return results
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set())
    this._listeners.get(type).add(fn)
  }

  removeEventListener(type, fn) {
    this._listeners.get(type)?.delete(fn)
  }

  dispatchKeyDown(init) {
    const event = {
      key: init.key,
      shiftKey: Boolean(init.shiftKey),
      target: init.target ?? globalThis.document.activeElement ?? this,
      defaultPrevented: false,
      propagationStopped: false,
      preventDefault() {
        this.defaultPrevented = true
      },
      stopPropagation() {
        this.propagationStopped = true
      },
    }
    for (const fn of this._listeners.get('keydown') ?? []) {
      fn(event)
    }
    return event
  }

  focus(options) {
    this.focusCalls.push(options)
    globalThis.document.activeElement = this
  }
}

class MockHTMLElement extends MockElement {
  constructor(tagName, options = {}) {
    super(tagName, options)
    if (this._supportsCheckVisibility) {
      this.checkVisibility = (opts = {}) => {
        let node = this
        while (node) {
          if (node.hidden || node.style.display === 'none') return false
          if (opts.checkVisibilityCSS && node.style.visibility === 'hidden') return false
          node = node.parentElement
        }
        return true
      }
    }
  }
}

function installMockDom(activeElement) {
  globalThis.Element = MockElement
  globalThis.HTMLElement = MockHTMLElement
  globalThis.document = { activeElement }
  globalThis.window = {
    getComputedStyle(node) {
      return {
        display: node.style.display,
        visibility: node.style.visibility,
      }
    },
  }
}

/**
 * Mounts useModalDialog directly using React 18's hook dispatcher so we exercise
 * the real hook lifecycle (ref attachment, useEffect mount, keydown handler, unmount).
 */
function mountUseModalDialog(container, options = {}) {
  const internals = React.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED
  const prevDispatcher = internals.ReactCurrentDispatcher.current
  const refs = []
  let pendingEffect = null

  internals.ReactCurrentDispatcher.current = {
    useRef(initialValue) {
      const ref = { current: initialValue }
      refs.push(ref)
      return ref
    },
    useEffect(effect) {
      pendingEffect = effect
    },
  }

  let containerRef
  try {
    containerRef = useModalDialog(options)
  } finally {
    internals.ReactCurrentDispatcher.current = prevDispatcher
  }

  containerRef.current = container
  const cleanup = pendingEffect ? pendingEffect() : undefined
  return {
    containerRef,
    unmount() {
      if (typeof cleanup === 'function') cleanup()
    },
  }
}

function createFiftyControlModal({ supportsCheckVisibility = true } = {}) {
  const container = new MockHTMLElement('div', { id: 'modal', supportsCheckVisibility })
  const controls = []

  // 46 normal visible buttons
  for (let i = 0; i < 46; i += 1) {
    const btn = new MockHTMLElement('button', {
      id: `btn-${i}`,
      supportsCheckVisibility,
    })
    container.appendChild(btn)
    controls.push(btn)
  }

  // Control 47: visible button with position: fixed (offsetParent === null in browsers)
  const fixedBtn = new MockHTMLElement('button', {
    id: 'btn-fixed',
    position: 'fixed',
    supportsCheckVisibility,
  })
  container.appendChild(fixedBtn)
  controls.push(fixedBtn)

  // Control 48: directly hidden button
  const hiddenBtn = new MockHTMLElement('button', {
    id: 'btn-hidden',
    hidden: true,
    supportsCheckVisibility,
  })
  container.appendChild(hiddenBtn)
  controls.push(hiddenBtn)

  // Control 49: button inside an inert wrapper
  const inertWrapper = new MockHTMLElement('div', {
    id: 'inert-wrapper',
    inert: true,
    supportsCheckVisibility,
  })
  const inertBtn = new MockHTMLElement('button', {
    id: 'btn-inert',
    supportsCheckVisibility,
  })
  inertWrapper.appendChild(inertBtn)
  container.appendChild(inertWrapper)
  controls.push(inertBtn)

  // Control 50: button inside a display:none wrapper
  const displayNoneWrapper = new MockHTMLElement('div', {
    id: 'display-none-wrapper',
    display: 'none',
    supportsCheckVisibility,
  })
  const displayNoneBtn = new MockHTMLElement('button', {
    id: 'btn-display-none',
    supportsCheckVisibility,
  })
  displayNoneWrapper.appendChild(displayNoneBtn)
  container.appendChild(displayNoneWrapper)
  controls.push(displayNoneBtn)

  assert.equal(controls.length, 50, 'modal should contain exactly 50 controls')
  return { container, controls, firstBtn: controls[0], fixedBtn, hiddenBtn, inertBtn, displayNoneBtn }
}

const failures = []
function check(name, fn) {
  try {
    fn()
    console.log(`PASS  ${name}`)
  } catch (err) {
    console.error(`FAIL  ${name}: ${err.message}`)
    failures.push({ name, err })
  }
}

check('50-control modal (checkVisibility): 0 offsetParent reads across 10 Tabs, fixed included, hidden excluded, preventScroll on mount/unmount', () => {
  offsetParentReads = 0
  const triggerBtn = new MockHTMLElement('button', { id: 'trigger' })
  installMockDom(triggerBtn)

  const { container, firstBtn, fixedBtn, hiddenBtn } = createFiftyControlModal({
    supportsCheckVisibility: true,
  })

  const { unmount } = mountUseModalDialog(container)

  // Initial container focus must use preventScroll: true
  assert.deepEqual(
    container.focusCalls[0],
    { preventScroll: true },
    'initial container.focus() should pass { preventScroll: true }',
  )

  // Run 10 Tab presses alternating wrap boundaries:
  // 1) From firstBtn + Shift+Tab -> should wrap to fixedBtn (skipping hidden/inert/display:none)
  // 2) From fixedBtn + Tab -> should wrap to firstBtn
  globalThis.document.activeElement = firstBtn
  for (let i = 0; i < 10; i += 1) {
    if (i % 2 === 0) {
      const ev = container.dispatchKeyDown({ key: 'Tab', shiftKey: true, target: firstBtn })
      assert.equal(ev.defaultPrevented, true, `Shift+Tab #${i + 1} should wrap focus`)
      assert.equal(
        globalThis.document.activeElement,
        fixedBtn,
        `Shift+Tab from firstBtn should focus visible position:fixed button (not ${globalThis.document.activeElement?.id})`,
      )
    } else {
      const ev = container.dispatchKeyDown({ key: 'Tab', shiftKey: false, target: fixedBtn })
      assert.equal(ev.defaultPrevented, true, `Tab #${i + 1} should wrap focus`)
      assert.equal(
        globalThis.document.activeElement,
        firstBtn,
        `Tab from fixedBtn should wrap to firstBtn (not ${globalThis.document.activeElement?.id})`,
      )
    }
  }

  assert.equal(hiddenBtn.focusCalls.length, 0, 'hidden button must never receive focus')
  assert.equal(offsetParentReads, 0, `expected 0 offsetParent reads across 10 Tabs, got ${offsetParentReads}`)

  unmount()
  assert.equal(triggerBtn.focusCalls.length, 1, 'unmount should restore focus to trigger')
  assert.deepEqual(
    triggerBtn.focusCalls[0],
    { preventScroll: true },
    'unmount previouslyFocused.focus() should pass { preventScroll: true }',
  )
})

check('50-control modal (fallback without checkVisibility): 0 offsetParent reads, fixed included, hidden/visibility:hidden excluded', () => {
  offsetParentReads = 0
  const triggerBtn = new MockHTMLElement('button', { id: 'trigger', supportsCheckVisibility: false })
  installMockDom(triggerBtn)

  const { container, firstBtn, fixedBtn, hiddenBtn } = createFiftyControlModal({
    supportsCheckVisibility: false,
  })
  const visHiddenBtn = new MockHTMLElement('button', {
    id: 'btn-vis-hidden',
    visibility: 'hidden',
    supportsCheckVisibility: false,
  })
  container.appendChild(visHiddenBtn)

  const { unmount } = mountUseModalDialog(container, { initialFocus: 'first' })
  assert.equal(globalThis.document.activeElement, firstBtn, 'initialFocus=first focuses first visible control')
  assert.deepEqual(
    firstBtn.focusCalls[0],
    { preventScroll: true },
    'initialFocus=first should pass { preventScroll: true }',
  )

  const ev = container.dispatchKeyDown({ key: 'Tab', shiftKey: true, target: firstBtn })
  assert.equal(ev.defaultPrevented, true, 'Shift+Tab should wrap in fallback mode')
  assert.equal(
    globalThis.document.activeElement,
    fixedBtn,
    `fallback Shift+Tab should focus visible position:fixed button (got ${globalThis.document.activeElement?.id})`,
  )
  assert.equal(hiddenBtn.focusCalls.length, 0, 'hidden button excluded in fallback mode')
  assert.equal(visHiddenBtn.focusCalls.length, 0, 'visibility:hidden button excluded in fallback mode')
  assert.equal(offsetParentReads, 0, `expected 0 offsetParent reads in fallback mode, got ${offsetParentReads}`)

  unmount()
  assert.deepEqual(triggerBtn.focusCalls[0], { preventScroll: true })
})

check('empty modal Tab fallback passes { preventScroll: true } and detached previouslyFocused is skipped on unmount', () => {
  offsetParentReads = 0
  const triggerBtn = new MockHTMLElement('button', { id: 'trigger' })
  installMockDom(triggerBtn)

  const emptyModal = new MockHTMLElement('div', { id: 'empty-modal' })
  const { unmount } = mountUseModalDialog(emptyModal)

  const ev = emptyModal.dispatchKeyDown({ key: 'Tab', target: emptyModal })
  assert.equal(ev.defaultPrevented, true, 'Tab in empty modal prevents default')
  assert.equal(emptyModal.focusCalls.length, 2, 'container.focus called on mount and empty Tab')
  assert.deepEqual(
    emptyModal.focusCalls[1],
    { preventScroll: true },
    'empty-modal Tab fallback container.focus() should pass { preventScroll: true }',
  )

  triggerBtn.isConnected = false
  unmount()
  assert.equal(triggerBtn.focusCalls.length, 0, 'detached previouslyFocused must not be focused on unmount')
  assert.equal(offsetParentReads, 0, 'expected 0 offsetParent reads in empty modal')
})

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed.`)
  process.exit(1)
}
console.log('\nAll modal dialog focus checks passed.')
