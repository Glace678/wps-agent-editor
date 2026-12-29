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
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { url: 'http://localhost/' })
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
  const event = new dom.window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  let stopped = false
  const originalStop = event.stopPropagation.bind(event)
  event.stopPropagation = () => { stopped = true; originalStop() }
  target.dispatchEvent(event)
  return { event, defaultPrevented: event.defaultPrevented, stopped }
}

function dispatchWheel(dom: DomInstance, target: EventTarget, init: WheelEventInit) {
  const event = new dom.window.WheelEvent('wheel', { bubbles: true, cancelable: true, ...init })
  let stopped = false
  const originalStop = event.stopPropagation.bind(event)
  event.stopPropagation = () => { stopped = true; originalStop() }
  target.dispatchEvent(event)
  return { event, defaultPrevented: event.defaultPrevented, stopped }
}

let passed = 0
async function test(name: string, fn: () => void | Promise<void>) {
  try { await fn(); console.log(`PASS  ${name}`); passed += 1 } catch (err) {
    console.error(`FAIL  ${name}`); console.error(err); process.exitCode = 1
  }
}

async function main() {
await test('hasActiveModalDialog detects active modals and ignores non-modal, hidden, and inert dialogs', () => {
  assert.equal(hasActiveModalDialog(), false, 'must return false when document is undefined')
  const { cleanup } = setupDomEnv('<div id="host"></div>')
  try {
    assert.equal(hasActiveModalDialog(), false)
    const modeless = document.createElement('div')
    modeless.setAttribute('role', 'dialog')
    modeless.setAttribute('aria-modal', 'false')
    document.body.appendChild(modeless)
    assert.equal(hasActiveModalDialog(), false)

    const hiddenModal = document.createElement('div')
    hiddenModal.setAttribute('role', 'dialog')
    hiddenModal.setAttribute('aria-modal', 'true')
    hiddenModal.setAttribute('hidden', '')
    document.body.appendChild(hiddenModal)
    assert.equal(hasActiveModalDialog(), false)

    const inertAncestor = document.createElement('div')
    inertAncestor.setAttribute('inert', '')
    const nestedInertModal = document.createElement('div')
    nestedInertModal.setAttribute('role', 'dialog')
    nestedInertModal.setAttribute('aria-modal', 'true')
    inertAncestor.appendChild(nestedInertModal)
    document.body.appendChild(inertAncestor)
    assert.equal(hasActiveModalDialog(), false)

    const activeModal = document.createElement('div')
    activeModal.setAttribute('role', 'dialog')
    activeModal.setAttribute('aria-modal', 'true')
    document.body.appendChild(activeModal)
    assert.equal(hasActiveModalDialog(), true)
    activeModal.remove()
    assert.equal(hasActiveModalDialog(), false)
  } finally { cleanup() }
})

await test('blocks global Office shortcuts while a modal dialog is open across all focus targets', async () => {
  const { dom, cleanup } = setupDomEnv(`
    <div id="host"></div>
    <div id="active-modal" role="dialog" aria-modal="true" tabindex="-1">
      <input id="modal-input" type="text" />
      <button id="modal-button" type="button">Confirm</button>
    </div>
    <div id="portalled-popover" role="listbox"><button id="popover-option" type="button">Option A</button></div>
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
    function ListenerHost() { useGlobalOfficeShortcutListener(true); return null }
    root = createRoot(document.getElementById('host')!)
    await act(async () => { root!.render(createElement(ListenerHost)) })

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
        assert.equal(res.defaultPrevented, false, `${chordName} on ${targetName}`)
        assert.equal(res.stopped, false, `${chordName} on ${targetName}`)
      }
    }
    assert.deepEqual(invoked, [])
    document.getElementById('active-modal')!.remove()
    assert.equal(dispatchKeyDown(dom, document.body, { key: 's', ctrlKey: true }).defaultPrevented, true)
    assert.deepEqual(invoked, ['save'])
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
    __setActiveForTests('excel', { save: () => { invoked.push('save') }, find: () => { invoked.push('find') } })
    function ListenerHost() { useGlobalOfficeShortcutListener(true); return null }
    root = createRoot(document.getElementById('host')!)
    await act(async () => { root!.render(createElement(ListenerHost)) })
    assert.equal(dispatchKeyDown(dom, document.body, { key: 's', ctrlKey: true }).defaultPrevented, true)
    assert.equal(dispatchKeyDown(dom, document.getElementById('pop-btn')!, { key: 'f', ctrlKey: true }).defaultPrevented, true)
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
    <div id="active-modal" role="dialog" aria-modal="true" tabindex="-1"><button id="modal-btn" type="button">Close</button></div>
    <div id="portalled-dropdown"><button id="dropdown-btn" type="button">Item</button></div>
  `)
  let root: Root | undefined
  try {
    const DocumentZoom = await loadDocumentZoom()
    function ZoomHost() {
      useGlobalOfficeShortcutListener(true)
      return createElement(DocumentZoom, null, createElement('div', { id: 'doc-body' }, 'Document'))
    }
    const host = document.getElementById('host')!
    root = createRoot(host)
    await act(async () => { root!.render(createElement(ZoomHost)) })
    const zoomRoot = host.querySelector('.document-zoom-root') as HTMLElement
    assert.ok(zoomRoot)
    assert.equal(zoomRoot.getAttribute('data-document-zoom'), '1')

    for (const target of [document.getElementById('modal-btn')!, document.getElementById('dropdown-btn')!, document.body]) {
      for (const init of [
        { key: '=', code: 'Equal', ctrlKey: true },
        { key: '+', code: 'Equal', ctrlKey: true, shiftKey: true },
        { key: '-', code: 'Minus', ctrlKey: true },
        { key: '0', code: 'Digit0', ctrlKey: true },
      ]) {
        let res!: { defaultPrevented: boolean }
        await act(async () => { res = dispatchKeyDown(dom, target, init) })
        assert.equal(res.defaultPrevented, false)
        assert.equal(zoomRoot.getAttribute('data-document-zoom'), '1')
      }
    }
    let wheelRes!: { defaultPrevented: boolean; stopped: boolean }
    await act(async () => { wheelRes = dispatchWheel(dom, zoomRoot, { deltaY: -120, ctrlKey: true }) })
    assert.equal(wheelRes.defaultPrevented, false)
    assert.equal(wheelRes.stopped, false)

    document.getElementById('active-modal')!.remove()
    const modeless = document.createElement('div')
    modeless.setAttribute('role', 'dialog')
    modeless.setAttribute('aria-modal', 'false')
    document.body.appendChild(modeless)

    let zoomInRes!: { defaultPrevented: boolean }
    await act(async () => { zoomInRes = dispatchKeyDown(dom, document.body, { key: '=', code: 'Equal', ctrlKey: true }) })
    assert.equal(zoomInRes.defaultPrevented, true)
    assert.equal(zoomRoot.getAttribute('data-document-zoom'), '1.1')

    await act(async () => { dispatchKeyDown(dom, document.body, { key: '-', code: 'Minus', ctrlKey: true }) })
    assert.equal(zoomRoot.getAttribute('data-document-zoom'), '1')
  } finally {
    if (root) await act(async () => { root!.unmount() })
    cleanup()
  }
})

console.log(`\n${passed} modal shortcut isolation tests passed`)
if (process.exitCode) process.exit(1)
}
main().catch((err) => { console.error(err); process.exit(1) })
