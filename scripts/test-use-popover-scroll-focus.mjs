import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { usePopover } from '../src/hooks/use-popover.ts'

function createRafController() {
  let nextId = 1
  const pending = new Map()
  let scheduledCount = 0
  let cancelledCount = 0

  const requestAnimationFrame = (cb) => {
    const id = nextId++
    scheduledCount++
    pending.set(id, cb)
    return id
  }

  const cancelAnimationFrame = (id) => {
    if (pending.delete(id)) {
      cancelledCount++
    }
  }

  const flush = (limit = 10) => {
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

  const flushOnce = () => {
    const batch = [...pending.entries()]
    pending.clear()
    for (const [, cb] of batch) {
      cb(16)
    }
    return batch.length
  }

  const resetCounts = () => {
    scheduledCount = 0
    cancelledCount = 0
  }

  return {
    requestAnimationFrame,
    cancelAnimationFrame,
    flush,
    flushOnce,
    resetCounts,
    get pendingCount() { return pending.size },
    get scheduledCount() { return scheduledCount },
    get cancelledCount() { return cancelledCount },
  }
}

async function withPopoverHarness(fn) {
  const dom = new JSDOM(
    '<div id="ancestor"><div id="host"></div></div><button id="outside-control" type="button">Outside</button>',
    { url: 'http://localhost/' },
  )
  const raf = createRafController()
  dom.window.requestAnimationFrame = raf.requestAnimationFrame
  dom.window.cancelAnimationFrame = raf.cancelAnimationFrame
  Object.defineProperty(dom.window, 'innerWidth', { value: 1280, configurable: true })
  Object.defineProperty(dom.window, 'innerHeight', { value: 800, configurable: true })

  const env = {
    window: dom.window,
    document: dom.window.document,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event,
    requestAnimationFrame: raf.requestAnimationFrame,
    cancelAnimationFrame: raf.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const saved = Object.entries(env).map(([key, value]) => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    return [key, desc]
  })

  let triggerRect = { left: 100, top: 120, bottom: 156, width: 200, height: 36, right: 300 }
  let popoverRect = { left: 0, top: 0, bottom: 240, width: 256, height: 240, right: 256 }
  let triggerRectReads = 0
  let popoverRectReads = 0
  let renderCount = 0
  let api = null
  const triggerFocusCalls = []
  const observedPositions = []

  function TestPopover() {
    renderCount++
    const popover = usePopover({ minWidth: 256 })
    api = popover
    observedPositions.push(popover.position)

    return createElement(
      'div',
      null,
      createElement(
        'button',
        {
          id: 'trigger',
          type: 'button',
          ref: (node) => {
            popover.triggerRef.current = node
            if (node && !node.__patched) {
              node.__patched = true
              node.getBoundingClientRect = () => {
                triggerRectReads++
                return { ...triggerRect }
              }
              const origFocus = node.focus.bind(node)
              node.focus = (options) => {
                triggerFocusCalls.push(options)
                return origFocus(options)
              }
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
          ref: (node) => {
            popover.popoverRef.current = node
            if (node && !node.__patched) {
              node.__patched = true
              node.getBoundingClientRect = () => {
                popoverRectReads++
                return { ...popoverRect }
              }
            }
          },
        },
        createElement('input', {
          id: 'search',
          ref: (node) => { popover.initialFocusRef.current = node },
          onKeyDown: popover.keyboard.onSearchKeyDown,
        }),
        createElement(
          'div',
          {
            id: 'listbox',
            role: 'listbox',
            ref: (node) => { popover.optionsRef.current = node },
          },
          createElement('button', { id: 'opt-1', type: 'button', role: 'option' }, 'Option 1'),
        ),
      ),
    )
  }

  const { createRoot } = await import('react-dom/client')
  const host = dom.window.document.getElementById('host')
  const root = createRoot(host)
  let unmounted = false

  const unmount = async () => {
    if (!unmounted) {
      unmounted = true
      await act(async () => { root.unmount() })
    }
  }

  try {
    await act(async () => {
      root.render(createElement(TestPopover))
    })

    const openPopover = async () => {
      await act(async () => {
        api.show()
      })
      await act(async () => {
        raf.flush()
      })
    }

    const resetMetrics = () => {
      triggerRectReads = 0
      popoverRectReads = 0
      renderCount = 0
      observedPositions.length = 0
      triggerFocusCalls.length = 0
      raf.resetCounts()
    }

    await fn({
      dom,
      raf,
      openPopover,
      resetMetrics,
      unmount,
      get api() { return api },
      get triggerRectReads() { return triggerRectReads },
      get popoverRectReads() { return popoverRectReads },
      get totalRectReads() { return triggerRectReads + popoverRectReads },
      get renderCount() { return renderCount },
      get triggerFocusCalls() { return triggerFocusCalls },
      get observedPositions() { return observedPositions },
      setTriggerRect(next) { triggerRect = { ...triggerRect, ...next } },
      setPopoverRect(next) { popoverRect = { ...popoverRect, ...next } },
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

let passed = 0
let failed = 0

async function runTest(name, fn) {
  try {
    await fn()
    console.log(`PASS  ${name}`)
    passed++
  } catch (err) {
    console.error(`FAIL  ${name}`)
    console.error(err)
    failed++
    process.exitCode = 1
  }
}

await runTest('60 internal popover scroll events cause zero getBoundingClientRect reads and zero state updates', async () => {
  await withPopoverHarness(async (h) => {
    await h.openPopover()
    h.resetMetrics()

    const listbox = h.dom.window.document.getElementById('listbox')
    const popover = h.dom.window.document.getElementById('popover')
    assert.ok(listbox, 'listbox should be mounted')
    assert.ok(popover, 'popover should be mounted')

    await act(async () => {
      for (let i = 0; i < 50; i++) {
        listbox.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: false }))
      }
      for (let i = 0; i < 10; i++) {
        popover.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: false }))
      }
    })
    await act(async () => {
      h.raf.flush()
    })

    assert.equal(h.totalRectReads, 0, 'internal popover scroll must not trigger getBoundingClientRect')
    assert.equal(h.raf.scheduledCount, 0, 'internal popover scroll must not schedule rAF')
    assert.equal(h.renderCount, 0, 'internal popover scroll must not trigger setPosition re-renders')
  })
})

await runTest('60 external scroll events in one frame coalesce to one reposition run and zero state updates when geometry is unchanged', async () => {
  await withPopoverHarness(async (h) => {
    await h.openPopover()
    const initialPosition = h.api.position
    assert.ok(initialPosition, 'initial position should be computed')
    h.resetMetrics()

    const ancestor = h.dom.window.document.getElementById('ancestor')
    await act(async () => {
      for (let i = 0; i < 60; i++) {
        ancestor.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: false }))
      }
    })

    assert.equal(h.totalRectReads, 0, 'scroll events must defer layout reads until animation frame')
    assert.equal(h.raf.scheduledCount, 1, '60 scroll events in one frame must coalesce into 1 rAF')

    await act(async () => {
      h.raf.flushOnce()
    })

    assert.equal(h.triggerRectReads, 1, 'coalesced frame must read trigger rect once')
    assert.equal(h.popoverRectReads, 1, 'coalesced frame must read popover rect once')
    assert.equal(h.renderCount, 0, 'unchanged coordinates must skip setPosition state update')
    assert.equal(h.api.position, initialPosition, 'position object identity must be preserved when unchanged')
  })
})

await runTest('external ancestor scroll and resize with changed geometry update position once per frame', async () => {
  await withPopoverHarness(async (h) => {
    await h.openPopover()
    h.resetMetrics()

    const ancestor = h.dom.window.document.getElementById('ancestor')
    h.setTriggerRect({ left: 140, top: 200, bottom: 236 })

    await act(async () => {
      for (let i = 0; i < 10; i++) {
        ancestor.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: false }))
      }
      h.dom.window.dispatchEvent(new h.dom.window.Event('resize'))
    })

    assert.equal(h.raf.scheduledCount, 1, 'scroll and resize in same frame must share 1 rAF')

    await act(async () => {
      h.raf.flushOnce()
    })

    assert.equal(h.totalRectReads, 2, 'single coalesced reposition reads trigger and popover once')
    assert.equal(h.renderCount, 1, 'changed coordinates trigger exactly one re-render')
    assert.deepEqual(h.api.position, { left: 140, top: 240, width: 256 })
  })
})

await runTest('closing popover cancels pending reposition frame', async () => {
  await withPopoverHarness(async (h) => {
    await h.openPopover()
    h.resetMetrics()

    const ancestor = h.dom.window.document.getElementById('ancestor')
    await act(async () => {
      ancestor.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: false }))
    })
    assert.equal(h.raf.pendingCount, 1, 'external scroll should queue one reposition frame')

    await act(async () => {
      h.api.close(false)
    })
    assert.equal(h.raf.pendingCount, 0, 'close must cancel pending reposition frame')

    await act(async () => {
      h.raf.flush()
    })
    assert.equal(h.totalRectReads, 0, 'cancelled reposition frame must not run')
  })
})

await runTest('close(true) restores focus with preventScroll when focus was inside popover', async () => {
  await withPopoverHarness(async (h) => {
    await h.openPopover()
    const search = h.dom.window.document.getElementById('search')
    assert.equal(h.dom.window.document.activeElement, search, 'search input should have focus on open')
    h.resetMetrics()

    await act(async () => {
      h.api.close(true)
    })
    await act(async () => {
      h.raf.flushOnce()
    })

    assert.equal(h.triggerFocusCalls.length, 1, 'trigger.focus should be called once')
    assert.deepEqual(h.triggerFocusCalls[0], { preventScroll: true }, 'focus must pass { preventScroll: true }')
  })
})

await runTest('close(true) skips focus restoration if focus already moved to an external control', async () => {
  await withPopoverHarness(async (h) => {
    await h.openPopover()
    h.resetMetrics()

    const outside = h.dom.window.document.getElementById('outside-control')
    await act(async () => {
      h.api.close(true)
      outside.focus()
    })
    assert.equal(h.dom.window.document.activeElement, outside)

    await act(async () => {
      h.raf.flushOnce()
    })

    assert.equal(h.triggerFocusCalls.length, 0, 'must not steal focus from external control')
    assert.equal(h.dom.window.document.activeElement, outside, 'focus must remain on external control')
  })
})

await runTest('rapid close(true) followed by show() cancels stale focus restoration', async () => {
  await withPopoverHarness(async (h) => {
    await h.openPopover()
    h.resetMetrics()

    await act(async () => {
      h.api.close(true)
      h.api.show()
    })
    await act(async () => {
      h.raf.flush()
    })

    const search = h.dom.window.document.getElementById('search')
    assert.equal(h.triggerFocusCalls.length, 0, 'reopening must cancel pending focus restoration to trigger')
    assert.equal(h.dom.window.document.activeElement, search, 'focus must stay inside reopened popover')
  })
})

await runTest('close(true) followed by unmount cancels pending focus restoration', async () => {
  await withPopoverHarness(async (h) => {
    await h.openPopover()
    h.resetMetrics()

    await act(async () => {
      h.api.close(true)
    })
    await h.unmount()

    assert.equal(h.raf.pendingCount, 0, 'unmount must cancel pending restoreFocus frame')
    await act(async () => {
      h.raf.flush()
    })
    assert.equal(h.triggerFocusCalls.length, 0, 'unmounted popover must not restore focus')
  })
})

await runTest('keyboard.onSearchKeyDown ignores ArrowDown during IME composition and focuses option 0 when not composing', async () => {
  await withPopoverHarness(async (h) => {
    await h.openPopover()
    const doc = h.dom.window.document
    const search = doc.getElementById('search')
    const opt1 = doc.getElementById('opt-1')
    assert.ok(search, 'search input should be mounted')
    assert.ok(opt1, 'first option should be mounted')
    assert.equal(doc.activeElement?.id, 'search', 'search input should start focused')

    const dispatchKey = (key, opts = {}) => {
      const ev = new h.dom.window.KeyboardEvent('keydown', {
        key,
        bubbles: true,
        cancelable: true,
        isComposing: opts.isComposing ?? false,
      })
      if (typeof opts.keyCode === 'number') {
        Object.defineProperty(ev, 'keyCode', { value: opts.keyCode })
      }
      search.dispatchEvent(ev)
    }

    await act(async () => {
      dispatchKey('ArrowDown', { isComposing: true, keyCode: 40 })
      dispatchKey('ArrowDown', { isComposing: false, keyCode: 229 })
      search.dispatchEvent(new h.dom.window.Event('compositionstart', { bubbles: true }))
      dispatchKey('ArrowDown', { isComposing: false, keyCode: 40 })
    })
    assert.equal(doc.activeElement?.id, 'search', 'composing ArrowDown must keep focus in search input')

    await act(async () => {
      search.dispatchEvent(new h.dom.window.Event('compositionend', { bubbles: true }))
      dispatchKey('ArrowDown', { isComposing: false, keyCode: 40 })
    })
    assert.equal(doc.activeElement?.id, 'opt-1', 'non-composing ArrowDown must move focus to option 0')
  })
})

if (failed > 0 || process.exitCode) {
  console.error(`\n${passed} passed, ${failed} failed`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
