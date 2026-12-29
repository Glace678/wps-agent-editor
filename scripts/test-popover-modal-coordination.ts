import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { act, createElement, useState } from 'react'
import { createPortal } from 'react-dom'
import { isNodeInsideOwnedPopover, usePopover } from '../src/hooks/use-popover'
import { useModalDialog } from '../src/lib/use-modal-dialog'

interface RafController {
  requestAnimationFrame: (cb: FrameRequestCallback) => number
  cancelAnimationFrame: (id: number) => void
  flush: (limit?: number) => number
  flushOnce: () => number
  resetCounts: () => void
  readonly pendingCount: number
  readonly scheduledCount: number
}

function createRafController(): RafController {
  let nextId = 1
  const pending = new Map<number, FrameRequestCallback>()
  let scheduledCount = 0
  return {
    requestAnimationFrame: (cb) => {
      const id = nextId++
      scheduledCount++
      pending.set(id, cb)
      return id
    },
    cancelAnimationFrame: (id) => { pending.delete(id) },
    flush: (limit = 10) => {
      let executed = 0
      for (let pass = 0; pass < limit && pending.size > 0; pass++) {
        const batch = [...pending.entries()]
        pending.clear()
        for (const [, cb] of batch) { executed++; cb(16 * (pass + 1)) }
      }
      return executed
    },
    flushOnce: () => {
      const batch = [...pending.entries()]
      pending.clear()
      for (const [, cb] of batch) cb(16)
      return batch.length
    },
    resetCounts: () => { scheduledCount = 0 },
    get pendingCount() { return pending.size },
    get scheduledCount() { return scheduledCount },
  }
}

async function withDomHarness(fn: (h: {
  dom: InstanceType<typeof JSDOM>
  raf: RafController
  root: ReturnType<typeof import('react-dom/client').createRoot>
  unmount: () => Promise<void>
}) => Promise<void>): Promise<void> {
  const dom = new JSDOM(
    '<!doctype html><html><body><button id="outer-trigger" type="button">Open</button><div id="root"></div></body></html>',
    { url: 'http://localhost/' },
  )
  const raf = createRafController()
  dom.window.requestAnimationFrame = raf.requestAnimationFrame
  dom.window.cancelAnimationFrame = raf.cancelAnimationFrame
  Object.defineProperty(dom.window, 'innerWidth', { value: 1280, configurable: true, writable: true })
  Object.defineProperty(dom.window, 'innerHeight', { value: 800, configurable: true, writable: true })
  ;(dom.window.HTMLElement.prototype as unknown as Record<string, unknown>).attachEvent = () => {}
  ;(dom.window.HTMLElement.prototype as unknown as Record<string, unknown>).detachEvent = () => {}

  const env: Record<string, unknown> = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event, KeyboardEvent: dom.window.KeyboardEvent, DOMParser: dom.window.DOMParser,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: raf.requestAnimationFrame, cancelAnimationFrame: raf.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const saved = Object.entries(env).map(([key, value]) => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    return [key, desc] as const
  })
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(dom.window.document.getElementById('root')!)
  let unmounted = false
  const unmount = async () => {
    if (!unmounted) { unmounted = true; await act(async () => { root.unmount() }) }
  }
  try { await fn({ dom, raf, root, unmount }) } finally {
    await unmount()
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
}

async function testUnclampTriggersFollowupRemeasurement(): Promise<void> {
  await withDomHarness(async (h) => {
    Object.defineProperty(h.dom.window, 'innerHeight', { value: 300, configurable: true, writable: true })
    let popoverRectReads = 0
    let clamped = true
    let api: ReturnType<typeof usePopover> | null = null
    let triggerUnclampInBatch: (() => void) | null = null

    function TestPopover() {
      const [itemCount, setItemCount] = useState(10)
      const popover = usePopover({ minWidth: 256, contentKey: itemCount })
      api = popover
      clamped = popover.position?.maxHeight !== undefined
      triggerUnclampInBatch = () => { setItemCount(2) }
      return createElement('div', null,
        createElement('button', {
          id: 'trigger', type: 'button',
          ref: (node: HTMLButtonElement | null): void => {
            popover.triggerRef.current = node
            if (node) node.getBoundingClientRect = () => ({ left: 100, top: 220, right: 300, bottom: 256, width: 200, height: 36, x: 100, y: 220, toJSON: () => ({}) })
          },
        }, 'Trigger'),
        popover.open && createElement('div', {
          id: 'popover', role: 'dialog',
          ref: (node: HTMLDivElement | null): void => {
            popover.popoverRef.current = node
            if (node) {
              node.getBoundingClientRect = () => {
                popoverRectReads++
                const height = itemCount > 2 ? 260 : clamped ? 120 : 100
                return { left: 0, top: 0, right: 256, bottom: height, width: 256, height, x: 0, y: 0, toJSON: () => ({}) }
              }
              Object.defineProperty(node, 'scrollHeight', { configurable: true, get: () => (itemCount > 2 ? 260 : clamped ? 120 : 100) })
            }
          },
        }, `Items: ${itemCount}`),
      )
    }

    await act(async () => { h.root.render(createElement(TestPopover)) })
    await act(async () => { api!.show() })
    await act(async () => { h.raf.flush() })
    assert.ok(api!.position?.maxHeight !== undefined)

    popoverRectReads = 0
    h.raf.resetCounts()
    await act(async () => { triggerUnclampInBatch!() })
    assert.equal(api!.position?.maxHeight, undefined)
    assert.equal(h.raf.pendingCount, 2)
    const readsBefore = popoverRectReads
    await act(async () => { h.raf.flushOnce() })
    assert.ok(popoverRectReads > readsBefore)
    assert.equal(h.raf.pendingCount, 0)
  })
}

async function testContentKeyRepositionDoesNotStealFocus(): Promise<void> {
  await withDomHarness(async (h) => {
    let api: ReturnType<typeof usePopover> | null = null
    let setOptionCount: ((n: number) => void) | null = null
    let onContentReadyCalls = 0
    let popoverRectReads = 0
    function TestContentKeyPopover() {
      const [count, setCount] = useState(3)
      setOptionCount = setCount
      const popover = usePopover({
        minWidth: 256, contentKey: count,
        onContentReady: () => { onContentReadyCalls++; popover.initialFocusRef.current?.focus() },
      })
      api = popover
      return createElement('div', null,
        createElement('button', {
          id: 'trigger', type: 'button',
          ref: (node: HTMLButtonElement | null): void => {
            popover.triggerRef.current = node
            if (node) node.getBoundingClientRect = () => ({ left: 100, top: 120, right: 300, bottom: 156, width: 200, height: 36, x: 100, y: 120, toJSON: () => ({}) })
          },
        }, 'Trigger'),
        popover.open && createElement('div', {
          id: 'popover', role: 'dialog',
          ref: (node: HTMLDivElement | null): void => {
            popover.popoverRef.current = node
            if (node) node.getBoundingClientRect = () => {
              popoverRectReads++
              const height = 40 + count * 32
              return { left: 0, top: 0, right: 256, bottom: height, width: 256, height, x: 0, y: 0, toJSON: () => ({}) }
            }
          },
        },
          createElement('input', { id: 'search-input', ref: (n: HTMLInputElement | null): void => { popover.initialFocusRef.current = n } }),
          createElement('div', { id: 'listbox', role: 'listbox', ref: (n: HTMLDivElement | null): void => { popover.optionsRef.current = n } },
            ...Array.from({ length: count }, (_, i) => createElement('button', { key: i, id: `opt-${i}`, type: 'button', role: 'option' }, `Option ${i}`)),
          ),
        ),
      )
    }
    await act(async () => { h.root.render(createElement(TestContentKeyPopover)) })
    await act(async () => { api!.show() })
    await act(async () => { h.raf.flush() })
    const opt1 = h.dom.window.document.getElementById('opt-1')!
    assert.equal(onContentReadyCalls, 1)
    opt1.focus()
    popoverRectReads = 0
    await act(async () => { setOptionCount!(2) })
    await act(async () => { h.raf.flush() })
    assert.ok(popoverRectReads > 0)
    assert.equal(onContentReadyCalls, 1)
    assert.ok(h.dom.window.document.activeElement === opt1)
  })
}

async function testModalDialogPreservesAutoFocus(): Promise<void> {
  await withDomHarness(async (h) => {
    const outerTrigger = h.dom.window.document.getElementById('outer-trigger') as HTMLButtonElement
    outerTrigger.focus()
    function AutoFocusModal({ initialFocus }: { initialFocus?: 'first' | 'container' }) {
      const ref = useModalDialog<HTMLDivElement>({ initialFocus })
      return createElement('div', { ref, id: 'af-modal', role: 'dialog', 'aria-modal': 'true', tabIndex: -1 },
        createElement('button', { id: 'first-btn', type: 'button' }, 'First'),
        createElement('input', { id: 'af-input', autoFocus: true }),
      )
    }
    await act(async () => { h.root.render(createElement(AutoFocusModal)) })
    assert.ok(h.dom.window.document.activeElement === h.dom.window.document.getElementById('af-input'))
    await act(async () => { h.root.render(null) })
    outerTrigger.focus()
    await act(async () => { h.root.render(createElement(AutoFocusModal, { initialFocus: 'first' })) })
    assert.ok(h.dom.window.document.activeElement === h.dom.window.document.getElementById('af-input'))
  })
}

async function testTabInsideOwnedPortalledPopoverAndNestedModalSafety(): Promise<void> {
  await withDomHarness(async (h) => {
    let popoverApi: ReturnType<typeof usePopover> | null = null
    let setShowInnerModal: ((open: boolean) => void) | null = null
    function ModalWithPortalledPopover() {
      const dialogRef = useModalDialog<HTMLDivElement>({ initialFocus: 'first' })
      const [showInner, setShowInner] = useState(false)
      setShowInnerModal = setShowInner
      const popover = usePopover({ minWidth: 240 })
      popoverApi = popover
      const popup = popover.open && createPortal(
        createElement('div', {
          id: 'portalled-popover', role: 'dialog',
          ref: (node: HTMLDivElement | null): void => {
            popover.popoverRef.current = node
            if (node) node.getBoundingClientRect = () => ({ left: 0, top: 0, right: 240, bottom: 180, width: 240, height: 180, x: 0, y: 0, toJSON: () => ({}) })
          },
        },
          createElement('input', { id: 'popover-search', ref: (n: HTMLInputElement | null): void => { popover.initialFocusRef.current = n } }),
          createElement('button', { id: 'popover-opt-1', type: 'button', role: 'option' }, 'Opt 1'),
          createElement('button', { id: 'popover-opt-2', type: 'button', role: 'option' }, 'Opt 2'),
        ),
        h.dom.window.document.body,
      )
      return createElement('div', null,
        createElement('div', { ref: dialogRef, id: 'outer-modal', role: 'dialog', 'aria-modal': 'true', tabIndex: -1 },
          createElement('button', { id: 'modal-first', type: 'button' }, 'First'),
          createElement('button', {
            id: 'popover-trigger', type: 'button',
            ref: (node: HTMLButtonElement | null): void => {
              popover.triggerRef.current = node
              if (node) node.getBoundingClientRect = () => ({ left: 100, top: 120, right: 300, bottom: 156, width: 200, height: 36, x: 100, y: 120, toJSON: () => ({}) })
            },
          }, 'Open Popover'),
          createElement('button', { id: 'modal-last', type: 'button' }, 'Last'),
        ),
        popup,
        showInner && createElement(InnerModal),
      )
    }
    function InnerModal() {
      const innerRef = useModalDialog<HTMLDivElement>({ initialFocus: 'first' })
      return createElement('div', { ref: innerRef, id: 'inner-modal', role: 'dialog', 'aria-modal': 'true', tabIndex: -1 },
        createElement('button', { id: 'inner-first', type: 'button' }, 'Inner First'),
        createElement('button', { id: 'inner-last', type: 'button' }, 'Inner Last'),
      )
    }

    await act(async () => { h.root.render(createElement(ModalWithPortalledPopover)) })
    await act(async () => { popoverApi!.show() })
    await act(async () => { h.raf.flush() })

    const popoverSearch = h.dom.window.document.getElementById('popover-search')!
    const popoverOpt1 = h.dom.window.document.getElementById('popover-opt-1')!
    const modalFirst = h.dom.window.document.getElementById('modal-first')!
    const modalLast = h.dom.window.document.getElementById('modal-last')!
    assert.ok(h.dom.window.document.activeElement === popoverSearch)

    const tabEv = new h.dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    popoverSearch.dispatchEvent(tabEv)
    assert.equal(tabEv.defaultPrevented, false)
    assert.ok(h.dom.window.document.activeElement !== modalFirst)

    popoverOpt1.focus()
    const shiftTabEv = new h.dom.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true })
    popoverOpt1.dispatchEvent(shiftTabEv)
    assert.equal(shiftTabEv.defaultPrevented, false)
    assert.ok(h.dom.window.document.activeElement !== modalLast)

    await act(async () => { setShowInnerModal!(true) })
    const outerModal = h.dom.window.document.getElementById('outer-modal')!
    const innerModal = h.dom.window.document.getElementById('inner-modal')!
    const innerFirst = h.dom.window.document.getElementById('inner-first')!
    assert.ok(h.dom.window.document.activeElement === innerFirst)

    await act(async () => { popoverApi!.show() })
    await act(async () => { h.raf.flush() })
    const nestedPopoverOpt1 = h.dom.window.document.getElementById('popover-opt-1')!
    assert.equal(isNodeInsideOwnedPopover(outerModal, nestedPopoverOpt1), true)
    assert.equal(isNodeInsideOwnedPopover(innerModal, nestedPopoverOpt1), false)

    nestedPopoverOpt1.focus()
    const nestedTabEv = new h.dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    await act(async () => { nestedPopoverOpt1.dispatchEvent(nestedTabEv) })
    assert.equal(nestedTabEv.defaultPrevented, true)
    assert.ok(h.dom.window.document.activeElement === innerFirst)

    await act(async () => { setShowInnerModal!(false); popoverApi!.close(false) })
    assert.equal(isNodeInsideOwnedPopover(outerModal, nestedPopoverOpt1), false)
    const outerTrigger = h.dom.window.document.getElementById('outer-trigger') as HTMLButtonElement
    outerTrigger.focus()
    const outsideTabEv = new h.dom.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    outerTrigger.dispatchEvent(outsideTabEv)
    assert.equal(outsideTabEv.defaultPrevented, true)
    assert.ok(h.dom.window.document.activeElement === modalFirst)
  })
}

async function main(): Promise<void> {
  const tests: Array<[string, () => Promise<void>]> = [
    ['unclamp triggers follow-up rAF re-measurement under React 18 batching', testUnclampTriggersFollowupRemeasurement],
    ['contentKey change repositions without stealing focus from active option', testContentKeyRepositionDoesNotStealFocus],
    ['useModalDialog preserves declarative autoFocus descendant on open', testModalDialogPreservesAutoFocus],
    ['Tab/Shift+Tab inside owned portalled popover and nested modal safety', testTabInsideOwnedPortalledPopoverAndNestedModalSafety],
  ]
  for (const [name, fn] of tests) { await fn(); console.log(`PASS  ${name}`) }
}

main().catch((err) => { console.error(err); process.exit(1) })
