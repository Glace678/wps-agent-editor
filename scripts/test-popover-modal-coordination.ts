// Old-red / new-green regression tests for coordinated popover unclamp,
// contentKey focus stability, modal autoFocus preservation, and owned
// portalled popover Tab traversal inside useModalDialog.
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

  const requestAnimationFrame = (cb: FrameRequestCallback): number => {
    const id = nextId++
    scheduledCount++
    pending.set(id, cb)
    return id
  }

  const cancelAnimationFrame = (id: number): void => {
    pending.delete(id)
  }

  const flush = (limit = 10): number => {
    let executed = 0
    for (let pass = 0; pass < limit && pending.size > 0; pass++) {
      const batch = [...pending.entries()]
      pending.clear()
      for (const [, cb] of batch) {
        executed++
        cb(16 * (pass + 1))
      }
    }
    return executed
  }

  const flushOnce = (): number => {
    const batch = [...pending.entries()]
    pending.clear()
    for (const [, cb] of batch) {
      cb(16)
    }
    return batch.length
  }

  const resetCounts = (): void => {
    scheduledCount = 0
  }

  return {
    requestAnimationFrame,
    cancelAnimationFrame,
    flush,
    flushOnce,
    resetCounts,
    get pendingCount() {
      return pending.size
    },
    get scheduledCount() {
      return scheduledCount
    },
  }
}

interface DomHarness {
  dom: InstanceType<typeof JSDOM>
  raf: RafController
  root: ReturnType<typeof import('react-dom/client').createRoot>
  unmount: () => Promise<void>
}

async function withDomHarness(fn: (h: DomHarness) => Promise<void>): Promise<void> {
  const dom = new JSDOM(
    '<!doctype html><html><body><button id="outer-trigger" type="button">Open</button><div id="root"></div></body></html>',
    { url: 'http://localhost/' },
  )
  const raf = createRafController()
  dom.window.requestAnimationFrame = raf.requestAnimationFrame
  dom.window.cancelAnimationFrame = raf.cancelAnimationFrame
  Object.defineProperty(dom.window, 'innerWidth', { value: 1280, configurable: true, writable: true })
  Object.defineProperty(dom.window, 'innerHeight', { value: 800, configurable: true, writable: true })

  // React 18 JSDOM compatibility for controlled inputs
  ;(dom.window.HTMLElement.prototype as unknown as Record<string, unknown>).attachEvent = () => {}
  ;(dom.window.HTMLElement.prototype as unknown as Record<string, unknown>).detachEvent = () => {}

  const env: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    DOMParser: dom.window.DOMParser,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: raf.requestAnimationFrame,
    cancelAnimationFrame: raf.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const saved = Object.entries(env).map(([key, value]) => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    return [key, desc] as const
  })

  const { createRoot } = await import('react-dom/client')
  const rootEl = dom.window.document.getElementById('root')!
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
    await fn({ dom, raf, root, unmount })
  } finally {
    await unmount()
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
}

// 1. Unclamp transition (maxHeight defined -> undefined) under React 18 batching
async function testUnclampTriggersFollowupRemeasurement(): Promise<void> {
  await withDomHarness(async (h) => {
    // Tight viewport initially so popover gets clamped (maxHeight defined)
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
      triggerUnclampInBatch = () => {
        // React 18 automatic batching: updating state and triggering resize/reposition
        // in the same event/tick defers the functional updater in setPosition.
        setItemCount(2)
      }

      return createElement(
        'div',
        null,
        createElement(
          'button',
          {
            id: 'trigger',
            type: 'button',
            ref: (node: HTMLButtonElement | null): void => {
              popover.triggerRef.current = node
              if (node) {
                node.getBoundingClientRect = () => ({
                  left: 100,
                  top: 220,
                  right: 300,
                  bottom: 256,
                  width: 200,
                  height: 36,
                  x: 100,
                  y: 220,
                  toJSON: () => ({}),
                })
              }
            },
          },
          'Trigger',
        ),
        popover.open && createElement(
          'div',
          {
            id: 'popover',
            role: 'dialog',
            ref: (node: HTMLDivElement | null): void => {
              popover.popoverRef.current = node
              if (node) {
                node.getBoundingClientRect = () => {
                  popoverRectReads++
                  // With 10 items, height is 260 (> availableAbove 204 -> clamped).
                  // With 2 items, height is 120 (<= availableAbove 204 -> unclamped),
                  // and after unclamp settles, natural height is 100.
                  const height = itemCount > 2 ? 260 : clamped ? 120 : 100
                  return {
                    left: 0,
                    top: 0,
                    right: 256,
                    bottom: height,
                    width: 256,
                    height,
                    x: 0,
                    y: 0,
                    toJSON: () => ({}),
                  }
                }
                Object.defineProperty(node, 'scrollHeight', {
                  configurable: true,
                  get: () => (itemCount > 2 ? 260 : clamped ? 120 : 100),
                })
              }
            },
          },
          `Items: ${itemCount}`,
        ),
      )
    }

    await act(async () => {
      h.root.render(createElement(TestPopover))
    })

    // Open in tight viewport (innerHeight=300, trigger top=220 -> availableAbove=204 < 260 -> clamped)
    await act(async () => {
      api!.show()
    })
    await act(async () => {
      h.raf.flush()
    })
    assert.ok(
      api!.position?.maxHeight !== undefined,
      'popover should be clamped with maxHeight in tight viewport',
    )

    // Shrink itemCount from 10 -> 2 so useLayoutEffect runs reposition() while React 18
    // is in commit/batching phase (where setPosition functional updater is deferred).
    popoverRectReads = 0
    h.raf.resetCounts()

    await act(async () => {
      triggerUnclampInBatch!()
    })
    assert.equal(api!.position?.maxHeight, undefined, 'popover should now be unclamped')
    // Note: useLayoutEffect itself schedules 1 rAF; when unclamp triggers its own
    // repositionFrameRef rAF, we expect 2 pending rAFs (or if we flush once and
    // test resize after batched state update, let's verify repositionFrameRef specifically).
    assert.equal(
      h.raf.pendingCount,
      2,
      'unclamping from maxHeight inside React 18 batch must schedule follow-up repositionFrameRef rAF',
    )

    const readsBeforeFollowup = popoverRectReads
    await act(async () => {
      h.raf.flushOnce()
    })
    assert.ok(
      popoverRectReads > readsBeforeFollowup,
      'follow-up rAF must re-measure popover geometry after unclamping',
    )
    assert.equal(
      h.raf.pendingCount,
      0,
      'follow-up rAF must not loop once unclamped',
    )
  })
}

// 2. Changing contentKey while open repositions without stealing focus from [role="option"]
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
        minWidth: 256,
        contentKey: count,
        onContentReady: () => {
          onContentReadyCalls++
          popover.initialFocusRef.current?.focus()
        },
      })
      api = popover

      return createElement(
        'div',
        null,
        createElement(
          'button',
          {
            id: 'trigger',
            type: 'button',
            ref: (node: HTMLButtonElement | null): void => {
              popover.triggerRef.current = node
              if (node) {
                node.getBoundingClientRect = () => ({
                  left: 100,
                  top: 120,
                  right: 300,
                  bottom: 156,
                  width: 200,
                  height: 36,
                  x: 100,
                  y: 120,
                  toJSON: () => ({}),
                })
              }
            },
          },
          'Trigger',
        ),
        popover.open && createElement(
          'div',
          {
            id: 'popover',
            role: 'dialog',
            ref: (node: HTMLDivElement | null): void => {
              popover.popoverRef.current = node
              if (node) {
                node.getBoundingClientRect = () => {
                  popoverRectReads++
                  const height = 40 + count * 32
                  return {
                    left: 0,
                    top: 0,
                    right: 256,
                    bottom: height,
                    width: 256,
                    height,
                    x: 0,
                    y: 0,
                    toJSON: () => ({}),
                  }
                }
              }
            },
          },
          createElement('input', {
            id: 'search-input',
            ref: (node: HTMLInputElement | null): void => {
              popover.initialFocusRef.current = node
            },
          }),
          createElement(
            'div',
            {
              id: 'listbox',
              role: 'listbox',
              ref: (node: HTMLDivElement | null): void => {
                popover.optionsRef.current = node
              },
            },
            ...Array.from({ length: count }, (_, i) =>
              createElement(
                'button',
                { key: i, id: `opt-${i}`, type: 'button', role: 'option' },
                `Option ${i}`,
              ),
            ),
          ),
        ),
      )
    }

    await act(async () => {
      h.root.render(createElement(TestContentKeyPopover))
    })

    await act(async () => {
      api!.show()
    })
    await act(async () => {
      h.raf.flush()
    })

    const searchInput = h.dom.window.document.getElementById('search-input')!
    const opt1 = h.dom.window.document.getElementById('opt-1')!
    assert.equal(onContentReadyCalls, 1, 'onContentReady should run once on initial open')
    assert.ok(h.dom.window.document.activeElement === searchInput, 'search input should receive initial focus')

    // User navigates to option 1
    opt1.focus()
    assert.ok(h.dom.window.document.activeElement === opt1, 'opt-1 should be focused')

    popoverRectReads = 0
    // Option count changes while popover stays open
    await act(async () => {
      setOptionCount!(2)
    })
    await act(async () => {
      h.raf.flush()
    })

    assert.ok(popoverRectReads > 0, 'contentKey change should still trigger reposition')
    assert.equal(onContentReadyCalls, 1, 'contentKey change must not re-invoke onContentReady')
    assert.ok(
      h.dom.window.document.activeElement === opt1,
      `contentKey change must not steal focus from focused option (activeElement was ${h.dom.window.document.activeElement?.id})`,
    )
  })
}

// 3. Opening useModalDialog with an autoFocus descendant preserves focus on that descendant
async function testModalDialogPreservesAutoFocus(): Promise<void> {
  await withDomHarness(async (h) => {
    const outerTrigger = h.dom.window.document.getElementById('outer-trigger') as HTMLButtonElement
    outerTrigger.focus()

    function AutoFocusModal({ initialFocus }: { initialFocus?: 'first' | 'container' }) {
      const ref = useModalDialog<HTMLDivElement>({ initialFocus })
      return createElement(
        'div',
        { ref, id: 'af-modal', role: 'dialog', 'aria-modal': 'true', tabIndex: -1 },
        createElement('button', { id: 'first-btn', type: 'button' }, 'First'),
        createElement('input', { id: 'af-input', autoFocus: true }),
      )
    }

    // Default initialFocus ('container')
    await act(async () => {
      h.root.render(createElement(AutoFocusModal))
    })
    const afInput1 = h.dom.window.document.getElementById('af-input')!
    assert.ok(
      h.dom.window.document.activeElement === afInput1,
      `autoFocus input must keep focus when initialFocus is default (got ${h.dom.window.document.activeElement?.id})`,
    )

    // Unmount and re-open with initialFocus: 'first'
    await act(async () => {
      h.root.render(null)
    })
    outerTrigger.focus()

    await act(async () => {
      h.root.render(createElement(AutoFocusModal, { initialFocus: 'first' }))
    })
    const afInput2 = h.dom.window.document.getElementById('af-input')!
    assert.ok(
      h.dom.window.document.activeElement === afInput2,
      `autoFocus input must keep focus when initialFocus is 'first' (got ${h.dom.window.document.activeElement?.id})`,
    )
  })
}

// 4. Tab / Shift+Tab inside an owned portalled usePopover triggered from useModalDialog
//    must not yank focus back to modal boundaries; nested modal safety enforced.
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
        createElement(
          'div',
          {
            id: 'portalled-popover',
            role: 'dialog',
            ref: (node: HTMLDivElement | null): void => {
              popover.popoverRef.current = node
              if (node) {
                node.getBoundingClientRect = () => ({
                  left: 0,
                  top: 0,
                  right: 240,
                  bottom: 180,
                  width: 240,
                  height: 180,
                  x: 0,
                  y: 0,
                  toJSON: () => ({}),
                })
              }
            },
          },
          createElement('input', {
            id: 'popover-search',
            ref: (node: HTMLInputElement | null): void => {
              popover.initialFocusRef.current = node
            },
          }),
          createElement('button', { id: 'popover-opt-1', type: 'button', role: 'option' }, 'Opt 1'),
          createElement('button', { id: 'popover-opt-2', type: 'button', role: 'option' }, 'Opt 2'),
        ),
        h.dom.window.document.body,
      )

      return createElement(
        'div',
        null,
        createElement(
          'div',
          { ref: dialogRef, id: 'outer-modal', role: 'dialog', 'aria-modal': 'true', tabIndex: -1 },
          createElement('button', { id: 'modal-first', type: 'button' }, 'First'),
          createElement(
            'button',
            {
              id: 'popover-trigger',
              type: 'button',
              ref: (node: HTMLButtonElement | null): void => {
                popover.triggerRef.current = node
                if (node) {
                  node.getBoundingClientRect = () => ({
                    left: 100,
                    top: 120,
                    right: 300,
                    bottom: 156,
                    width: 200,
                    height: 36,
                    x: 100,
                    y: 120,
                    toJSON: () => ({}),
                  })
                }
              },
            },
            'Open Popover',
          ),
          createElement('button', { id: 'modal-last', type: 'button' }, 'Last'),
        ),
        popup,
        showInner && createElement(InnerModal),
      )
    }

    function InnerModal() {
      const innerRef = useModalDialog<HTMLDivElement>({ initialFocus: 'first' })
      return createElement(
        'div',
        { ref: innerRef, id: 'inner-modal', role: 'dialog', 'aria-modal': 'true', tabIndex: -1 },
        createElement('button', { id: 'inner-first', type: 'button' }, 'Inner First'),
        createElement('button', { id: 'inner-last', type: 'button' }, 'Inner Last'),
      )
    }

    await act(async () => {
      h.root.render(createElement(ModalWithPortalledPopover))
    })

    // Open the portalled popover from inside outer-modal
    await act(async () => {
      popoverApi!.show()
    })
    await act(async () => {
      h.raf.flush()
    })

    const popoverSearch = h.dom.window.document.getElementById('popover-search')!
    const popoverOpt1 = h.dom.window.document.getElementById('popover-opt-1')!
    const modalFirst = h.dom.window.document.getElementById('modal-first')!
    const modalLast = h.dom.window.document.getElementById('modal-last')!

    assert.ok(
      h.dom.window.document.activeElement === popoverSearch,
      'popover search should be focused when opened',
    )

    // Press Tab while focused inside portalled popover -> must NOT be prevented or yanked to modalFirst
    const tabEv = new h.dom.window.KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    })
    popoverSearch.dispatchEvent(tabEv)
    assert.equal(
      tabEv.defaultPrevented,
      false,
      'Tab inside owned portalled popover must not be intercepted by parent modal',
    )
    assert.ok(
      h.dom.window.document.activeElement !== modalFirst,
      'Tab inside owned portalled popover must not yank focus to modal first element',
    )

    // Move focus to option and press Shift+Tab -> must NOT be prevented or yanked to modalLast
    popoverOpt1.focus()
    const shiftTabEv = new h.dom.window.KeyboardEvent('keydown', {
      key: 'Tab',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    })
    popoverOpt1.dispatchEvent(shiftTabEv)
    assert.equal(
      shiftTabEv.defaultPrevented,
      false,
      'Shift+Tab inside owned portalled popover must not be intercepted by parent modal',
    )
    assert.ok(
      h.dom.window.document.activeElement !== modalLast,
      'Shift+Tab inside owned portalled popover must not yank focus to modal last element',
    )

    // Nested modal safety: open an inner modal on top of outer-modal, then ensure
    // outer-modal's popover is open & connected while inner-modal is top-most.
    // The popover's trigger belongs to outer-modal, NOT inner-modal, so inner-modal
    // MUST still trap Tab if focus is inside outer-modal's popover.
    await act(async () => {
      setShowInnerModal!(true)
    })
    const outerModal = h.dom.window.document.getElementById('outer-modal')!
    const innerModal = h.dom.window.document.getElementById('inner-modal')!
    const innerFirst = h.dom.window.document.getElementById('inner-first')!
    assert.ok(h.dom.window.document.activeElement === innerFirst, 'inner modal should focus its first button')

    // Re-open outer popover so it is active & connected while inner-modal remains top-most
    await act(async () => {
      popoverApi!.show()
    })
    await act(async () => {
      h.raf.flush()
    })
    const nestedPopoverOpt1 = h.dom.window.document.getElementById('popover-opt-1')!
    assert.equal(
      isNodeInsideOwnedPopover(outerModal, nestedPopoverOpt1),
      true,
      'outer-modal owns the popover triggered inside outer-modal',
    )
    assert.equal(
      isNodeInsideOwnedPopover(innerModal, nestedPopoverOpt1),
      false,
      'inner-modal must NOT own a popover whose trigger belongs to outer-modal',
    )

    nestedPopoverOpt1.focus()
    const nestedTabEv = new h.dom.window.KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    })
    await act(async () => {
      nestedPopoverOpt1.dispatchEvent(nestedTabEv)
    })
    assert.equal(
      nestedTabEv.defaultPrevented,
      true,
      'top-most inner modal must NOT bypass Tab trap for a popover owned by an underlying modal',
    )
    assert.ok(
      h.dom.window.document.activeElement === innerFirst,
      'top-most inner modal must pull focus back to inner-first',
    )

    // Close inner modal and close popover; verify ownership cleanup and normal modal Tab trap
    await act(async () => {
      setShowInnerModal!(false)
      popoverApi!.close(false)
    })
    assert.equal(
      isNodeInsideOwnedPopover(outerModal, nestedPopoverOpt1),
      false,
      'ownership entry must be cleaned up after popover closes',
    )
    const outerTrigger = h.dom.window.document.getElementById('outer-trigger') as HTMLButtonElement
    outerTrigger.focus()
    const outsideTabEv = new h.dom.window.KeyboardEvent('keydown', {
      key: 'Tab',
      bubbles: true,
      cancelable: true,
    })
    outerTrigger.dispatchEvent(outsideTabEv)
    assert.equal(
      outsideTabEv.defaultPrevented,
      true,
      'after popover closes, Tab from outside modal must be trapped back into modal',
    )
    assert.ok(
      h.dom.window.document.activeElement === modalFirst,
      'after popover closes, Tab from outside modal must focus modalFirst',
    )
  })
}

async function main(): Promise<void> {
  const tests: Array<[string, () => Promise<void>]> = [
    ['unclamp triggers follow-up rAF re-measurement under React 18 batching', testUnclampTriggersFollowupRemeasurement],
    ['contentKey change repositions without stealing focus from active option', testContentKeyRepositionDoesNotStealFocus],
    ['useModalDialog preserves declarative autoFocus descendant on open', testModalDialogPreservesAutoFocus],
    ['Tab/Shift+Tab inside owned portalled popover and nested modal safety', testTabInsideOwnedPortalledPopoverAndNestedModalSafety],
  ]

  let passed = 0
  let failed = 0
  for (const [name, fn] of tests) {
    try {
      await fn()
      console.log(`PASS  ${name}`)
      passed++
    } catch (err) {
      console.error(`FAIL  ${name}`)
      console.error(err)
      failed++
    }
  }
  if (failed > 0) {
    console.error(`\n${passed} passed, ${failed} failed`)
    process.exit(1)
  }
  console.log(`\n${passed} passed`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
