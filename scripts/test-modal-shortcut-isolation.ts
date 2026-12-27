/**
 * Regression tests for modal dialog isolation of global Office shortcuts
 * (`useGlobalOfficeShortcutListener`) and document zoom (`DocumentZoom`).
 *
 * Verifies:
 * 1. `hasActiveModalDialog()` detects active `[role="dialog"][aria-modal="true"]`
 *    elements while ignoring non-modal dialogs (`aria-modal="false"` or omitted)
 *    and `[hidden]` / `[inert]` dialogs (including hidden/inert ancestors).
 * 2. When a modal dialog is open, `Ctrl+S`, `Ctrl+Z`, `Ctrl+P`, `Ctrl+F`,
 *    `Delete`, and `Backspace` do not invoke Office actions or call
 *    `preventDefault` / `stopPropagation` whether focus is on a modal input,
 *    a modal button, a portalled popover, or `document.body`.
 * 3. When a modal dialog is open, `Ctrl+=`, `Ctrl++`, `Ctrl+-`, `Ctrl+0`, and
 *    `Ctrl+wheel` do not mutate document zoom or show the zoom hint banner.
 * 4. With a non-modal dialog, a hidden/inert dialog, or after the modal unmounts,
 *    Office shortcuts and document zoom resume working normally.
 */
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { act, createElement, type ComponentType, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { __setActiveForTests } from '../src/lib/office-shortcuts/registry'
import {
  hasActiveModalDialog,
  useGlobalOfficeShortcutListener,
} from '../src/lib/office-shortcuts/useGlobalOfficeShortcutListener'

type DomInstance = InstanceType<typeof JSDOM>
type DocumentZoomComponent = ComponentType<{ children: ReactNode }>

async function loadDocumentZoom(): Promise<DocumentZoomComponent> {
  const modPath = '../src/components/layout/modules/DocumentZoom'
  const mod = (await import(modPath)) as { DocumentZoom: DocumentZoomComponent }
  return mod.DocumentZoom
}

function setupDomEnv(html = '<div id="host"></div>') {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
    url: 'http://localhost/',
  })
  const globals: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
    HTMLSelectElement: dom.window.HTMLSelectElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    WheelEvent: dom.window.WheelEvent,
    CustomEvent: dom.window.CustomEvent,
    localStorage: dom.window.localStorage,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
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

function dispatchKeyDown(dom: DomInstance, target: EventTarget, init: KeyboardEventInit) {
  const event = new dom.window.KeyboardEvent('keydown', {
    bubbles: true,
    cancelable: true,
    ...init,
  })
  let stopped = false
  const originalStop = event.stopPropagation.bind(event)
  event.stopPropagation = () => {
    stopped = true
    originalStop()
  }
  target.dispatchEvent(event)
  return { event, defaultPrevented: event.defaultPrevented, stopped }
}

function dispatchWheel(dom: DomInstance, target: EventTarget, init: WheelEventInit) {
  const event = new dom.window.WheelEvent('wheel', {
    bubbles: true,
    cancelable: true,
    ...init,
  })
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
await test('hasActiveModalDialog detects active modals and ignores non-modal, hidden, and inert dialogs', () => {
  assert.equal(typeof hasActiveModalDialog, 'function', 'hasActiveModalDialog must be exported')

  // SSR / Node safety when document is undefined
  assert.equal(typeof globalThis.document, 'undefined')
  assert.equal(hasActiveModalDialog(), false, 'must return false when document is undefined')

  const { cleanup } = setupDomEnv('<div id="host"></div>')
  try {
    assert.equal(hasActiveModalDialog(), false, 'no dialog mounted')

    // Non-modal dialog with aria-modal="false"
    const modeless = document.createElement('div')
    modeless.setAttribute('role', 'dialog')
    modeless.setAttribute('aria-modal', 'false')
    document.body.appendChild(modeless)
    assert.equal(hasActiveModalDialog(), false, 'aria-modal="false" must not trigger guard')

    // Non-modal dialog with omitted aria-modal
    const popoverDialog = document.createElement('div')
    popoverDialog.setAttribute('role', 'dialog')
    document.body.appendChild(popoverDialog)
    assert.equal(hasActiveModalDialog(), false, 'omitted aria-modal must not trigger guard')

    // Permanently mounted but [hidden] modal
    const hiddenModal = document.createElement('div')
    hiddenModal.setAttribute('role', 'dialog')
    hiddenModal.setAttribute('aria-modal', 'true')
    hiddenModal.setAttribute('hidden', '')
    document.body.appendChild(hiddenModal)
    assert.equal(hasActiveModalDialog(), false, '[hidden] modal must not trigger guard')

    // Permanently mounted but [inert] modal
    const inertModal = document.createElement('div')
    inertModal.setAttribute('role', 'dialog')
    inertModal.setAttribute('aria-modal', 'true')
    inertModal.setAttribute('inert', '')
    document.body.appendChild(inertModal)
    assert.equal(hasActiveModalDialog(), false, '[inert] modal must not trigger guard')

    // Modal inside a [hidden] or [inert] ancestor
    const hiddenAncestor = document.createElement('div')
    hiddenAncestor.setAttribute('hidden', '')
    const nestedHiddenModal = document.createElement('div')
    nestedHiddenModal.setAttribute('role', 'dialog')
    nestedHiddenModal.setAttribute('aria-modal', 'true')
    hiddenAncestor.appendChild(nestedHiddenModal)
    document.body.appendChild(hiddenAncestor)
    assert.equal(hasActiveModalDialog(), false, 'modal inside [hidden] ancestor must not trigger guard')

    const inertAncestor = document.createElement('div')
    inertAncestor.setAttribute('inert', '')
    const nestedInertModal = document.createElement('div')
    nestedInertModal.setAttribute('role', 'dialog')
    nestedInertModal.setAttribute('aria-modal', 'true')
    inertAncestor.appendChild(nestedInertModal)
    document.body.appendChild(inertAncestor)
    assert.equal(hasActiveModalDialog(), false, 'modal inside [inert] ancestor must not trigger guard')

    // Active visible modal coexisting with hidden/inert modals
    const activeModal = document.createElement('div')
    activeModal.setAttribute('role', 'dialog')
    activeModal.setAttribute('aria-modal', 'true')
    document.body.appendChild(activeModal)
    assert.equal(hasActiveModalDialog(), true, 'active modal must trigger guard even when hidden modals precede it')

    // Removing the active modal clears the guard
    activeModal.remove()
    assert.equal(hasActiveModalDialog(), false, 'removing active modal must clear guard')
  } finally {
    cleanup()
  }
})

await test('blocks global Office shortcuts while a modal dialog is open across all focus targets', async () => {
  const { dom, cleanup } = setupDomEnv(`
    <div id="host"></div>
    <div id="active-modal" role="dialog" aria-modal="true" tabindex="-1">
      <input id="modal-input" type="text" />
      <button id="modal-button" type="button">Confirm</button>
    </div>
    <div id="portalled-popover" role="listbox">
      <button id="popover-option" type="button">Option A</button>
    </div>
  `)
  let root: Root | undefined
  try {
    const invoked: string[] = []
    __setActiveForTests('word', {
      save: () => { invoked.push('save') },
      undo: () => { invoked.push('undo') },
      print: () => { invoked.push('print') },
      find: () => { invoked.push('find') },
      delete: () => { invoked.push('delete') },
    })

    function ListenerHost() {
      useGlobalOfficeShortcutListener(true)
      return null
    }
    root = createRoot(document.getElementById('host')!)
    await act(async () => {
      root!.render(createElement(ListenerHost))
    })

    const targets: Array<[string, EventTarget]> = [
      ['modal-input', document.getElementById('modal-input')!],
      ['modal-button', document.getElementById('modal-button')!],
      ['portalled-popover', document.getElementById('popover-option')!],
      ['document.body', document.body],
    ]

    const chords: Array<[string, KeyboardEventInit]> = [
      ['Ctrl+S', { key: 's', ctrlKey: true }],
      ['Ctrl+Z', { key: 'z', ctrlKey: true }],
      ['Ctrl+P', { key: 'p', ctrlKey: true }],
      ['Ctrl+F', { key: 'f', ctrlKey: true }],
      ['Delete', { key: 'Delete' }],
      ['Backspace', { key: 'Backspace' }],
    ]

    for (const [targetName, target] of targets) {
      for (const [chordName, init] of chords) {
        const res = dispatchKeyDown(dom, target, init)
        assert.equal(
          res.defaultPrevented,
          false,
          `${chordName} on ${targetName} must not preventDefault while modal is open`,
        )
        assert.equal(
          res.stopped,
          false,
          `${chordName} on ${targetName} must not stopPropagation while modal is open`,
        )
      }
    }
    assert.deepEqual(invoked, [], 'no Office actions may fire while modal is open')

    // After the modal unmounts, shortcuts resume working immediately.
    document.getElementById('active-modal')!.remove()
    for (const [chordName, init, expected] of [
      ['Ctrl+S', { key: 's', ctrlKey: true }, 'save'],
      ['Ctrl+Z', { key: 'z', ctrlKey: true }, 'undo'],
      ['Ctrl+P', { key: 'p', ctrlKey: true }, 'print'],
      ['Ctrl+F', { key: 'f', ctrlKey: true }, 'find'],
      ['Delete', { key: 'Delete' }, 'delete'],
    ] as Array<[string, KeyboardEventInit, string]>) {
      const res = dispatchKeyDown(dom, document.body, init)
      assert.equal(res.defaultPrevented, true, `${chordName} must work after modal closes`)
      assert.equal(res.stopped, true, `${chordName} must stopPropagation after modal closes`)
      assert.equal(invoked[invoked.length - 1], expected, `${chordName} must invoke ${expected}`)
    }
    assert.deepEqual(invoked, ['save', 'undo', 'print', 'find', 'delete'])
  } finally {
    if (root) await act(async () => { root!.unmount() })
    __setActiveForTests(null)
    cleanup()
  }
})

await test('allows global Office shortcuts when only non-modal or hidden/inert dialogs are mounted', async () => {
  const { dom, cleanup } = setupDomEnv(`
    <div id="host"></div>
    <div id="excel-find" role="dialog" aria-modal="false"><input id="find-box" /></div>
    <div id="popover-dialog" role="dialog"><button id="pop-btn" type="button">Filter</button></div>
    <div id="hidden-modal" role="dialog" aria-modal="true" hidden></div>
    <div id="inert-modal" role="dialog" aria-modal="true" inert></div>
  `)
  let root: Root | undefined
  try {
    const invoked: string[] = []
    __setActiveForTests('excel', {
      save: () => { invoked.push('save') },
      find: () => { invoked.push('find') },
    })

    function ListenerHost() {
      useGlobalOfficeShortcutListener(true)
      return null
    }
    root = createRoot(document.getElementById('host')!)
    await act(async () => {
      root!.render(createElement(ListenerHost))
    })

    const saveRes = dispatchKeyDown(dom, document.body, { key: 's', ctrlKey: true })
    assert.equal(saveRes.defaultPrevented, true, 'Ctrl+S must still work with non-modal/hidden dialogs')
    const findRes = dispatchKeyDown(dom, document.getElementById('pop-btn')!, { key: 'f', ctrlKey: true })
    assert.equal(findRes.defaultPrevented, true, 'Ctrl+F must still work with non-modal/hidden dialogs')
    assert.deepEqual(invoked, ['save', 'find'])
  } finally {
    if (root) await act(async () => { root!.unmount() })
    __setActiveForTests(null)
    cleanup()
  }
})

await test('blocks DocumentZoom keyboard and wheel zoom while a modal dialog is open and resumes after close', async () => {
  const { dom, cleanup } = setupDomEnv(`
    <div id="host"></div>
    <div id="active-modal" role="dialog" aria-modal="true" tabindex="-1">
      <button id="modal-btn" type="button">Close</button>
    </div>
    <div id="portalled-dropdown">
      <button id="dropdown-btn" type="button">Item</button>
    </div>
  `)
  let root: Root | undefined
  try {
    const DocumentZoom = await loadDocumentZoom()
    const host = document.getElementById('host')!
    root = createRoot(host)
    await act(async () => {
      root!.render(createElement(DocumentZoom, null, createElement('div', { id: 'doc-body' }, 'Document')))
    })

    const zoomRoot = host.querySelector('.document-zoom-root') as HTMLElement
    assert.ok(zoomRoot, 'DocumentZoom root should mount')
    assert.equal(zoomRoot.getAttribute('data-document-zoom'), '1')
    assert.equal(zoomRoot.style.getPropertyValue('--document-zoom'), '1')

    const zoomTargets: Array<[string, EventTarget]> = [
      ['modal-btn', document.getElementById('modal-btn')!],
      ['portalled-dropdown', document.getElementById('dropdown-btn')!],
      ['document.body', document.body],
    ]
    const zoomChords: Array<[string, KeyboardEventInit]> = [
      ['Ctrl+=', { key: '=', code: 'Equal', ctrlKey: true }],
      ['Ctrl++', { key: '+', code: 'Equal', ctrlKey: true, shiftKey: true }],
      ['Ctrl+-', { key: '-', code: 'Minus', ctrlKey: true }],
      ['Ctrl+0', { key: '0', code: 'Digit0', ctrlKey: true }],
    ]

    for (const [targetName, target] of zoomTargets) {
      for (const [chordName, init] of zoomChords) {
        let res!: { defaultPrevented: boolean; stopped: boolean }
        await act(async () => {
          res = dispatchKeyDown(dom, target, init)
        })
        assert.equal(
          res.defaultPrevented,
          false,
          `${chordName} on ${targetName} must not preventDefault while modal is open`,
        )
        assert.equal(
          zoomRoot.getAttribute('data-document-zoom'),
          '1',
          `${chordName} on ${targetName} must not change document zoom while modal is open`,
        )
        assert.equal(
          host.querySelector('[role="status"]'),
          null,
          `${chordName} must not show zoom hint banner while modal is open`,
        )
      }
    }

    // Ctrl+wheel on zoomRoot must also be ignored while modal is open
    let wheelRes!: { defaultPrevented: boolean; stopped: boolean }
    await act(async () => {
      wheelRes = dispatchWheel(dom, zoomRoot, { deltaY: -120, ctrlKey: true })
    })
    assert.equal(wheelRes.defaultPrevented, false, 'Ctrl+wheel must not preventDefault while modal is open')
    assert.equal(wheelRes.stopped, false, 'Ctrl+wheel must not stopPropagation while modal is open')
    assert.equal(zoomRoot.getAttribute('data-document-zoom'), '1', 'Ctrl+wheel must not mutate zoom while modal is open')

    // Non-modal dialog (aria-modal="false") does not block zoom after active modal unmounts
    document.getElementById('active-modal')!.remove()
    const modeless = document.createElement('div')
    modeless.setAttribute('role', 'dialog')
    modeless.setAttribute('aria-modal', 'false')
    document.body.appendChild(modeless)

    let zoomInRes!: { defaultPrevented: boolean }
    await act(async () => {
      zoomInRes = dispatchKeyDown(dom, document.body, { key: '=', code: 'Equal', ctrlKey: true })
    })
    assert.equal(zoomInRes.defaultPrevented, true, 'Ctrl+= must work after modal closes')
    assert.equal(zoomRoot.getAttribute('data-document-zoom'), '1.1', 'Ctrl+= must zoom in to 110%')
    assert.equal(zoomRoot.style.getPropertyValue('--document-zoom'), '1.1')

    let zoomOutRes!: { defaultPrevented: boolean }
    await act(async () => {
      zoomOutRes = dispatchKeyDown(dom, document.body, { key: '-', code: 'Minus', ctrlKey: true })
    })
    assert.equal(zoomOutRes.defaultPrevented, true, 'Ctrl+- must work after modal closes')
    assert.equal(zoomRoot.getAttribute('data-document-zoom'), '1', 'Ctrl+- must zoom back to 100%')

    await act(async () => {
      dispatchKeyDown(dom, document.body, { key: '=', code: 'Equal', ctrlKey: true })
    })
    assert.equal(zoomRoot.getAttribute('data-document-zoom'), '1.1')

    let zoomResetRes!: { defaultPrevented: boolean }
    await act(async () => {
      zoomResetRes = dispatchKeyDown(dom, document.body, { key: '0', code: 'Digit0', ctrlKey: true })
    })
    assert.equal(zoomResetRes.defaultPrevented, true, 'Ctrl+0 must work after modal closes')
    assert.equal(zoomRoot.getAttribute('data-document-zoom'), '1', 'Ctrl+0 must reset zoom to 100%')
  } finally {
    if (root) await act(async () => { root!.unmount() })
    cleanup()
  }
})

console.log(`\n${passed} modal shortcut isolation tests passed`)
if (process.exitCode) process.exit(1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
