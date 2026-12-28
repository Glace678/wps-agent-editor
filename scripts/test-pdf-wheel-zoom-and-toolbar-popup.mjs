import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { act, createElement, useRef } from 'react'
import {
  isBlockedShortcutTarget,
  usePdfEditShortcuts,
  usePdfViewShortcuts,
} from '../src/lightweight-office/editors/use-pdf-shortcuts.ts'
import { registerDocumentZoomOverride } from '../src/components/layout/modules/document-zoom-bridge.ts'
import { useGlobalOfficeShortcutListener } from '../src/lib/office-shortcuts/index.ts'
import { useFixedToolbarPopup } from '../src/lightweight-office/components/PdfToolbar.tsx'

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

  const flushOnce = () => {
    const batch = [...pending.entries()]
    pending.clear()
    for (const [, cb] of batch) {
      cb(16)
    }
    return batch.length
  }

  const flush = (limit = 10) => {
    let executed = 0
    for (let pass = 0; pass < limit && pending.size > 0; pass++) {
      executed += flushOnce()
    }
    return executed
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

function createDomEnv(html) {
  const dom = new JSDOM(html, { url: 'http://localhost/' })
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
    WheelEvent: dom.window.WheelEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
    PointerEvent: dom.window.MouseEvent,
    FocusEvent: dom.window.FocusEvent,
    requestAnimationFrame: raf.requestAnimationFrame,
    cancelAnimationFrame: raf.cancelAnimationFrame,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const saved = Object.entries(env).map(([key, value]) => {
    const desc = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    return [key, desc]
  })

  const restore = () => {
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
    dom.window.close()
  }

  return { dom, raf, restore }
}

async function withWheelHarness(fn) {
  const { dom, raf, restore } = createDomEnv('<div id="host"></div>')
  const { createRoot } = await import('react-dom/client')
  const host = dom.window.document.getElementById('host')
  const root = createRoot(host)

  let zoomInCount = 0
  let zoomOutCount = 0
  let zoomResetCount = 0
  const wheelListenerOptions = []

  const origAddEventListener = dom.window.HTMLElement.prototype.addEventListener
  dom.window.HTMLElement.prototype.addEventListener = function patchedAddEventListener(type, listener, options) {
    if (type === 'wheel') {
      wheelListenerOptions.push(options)
    }
    return origAddEventListener.call(this, type, listener, options)
  }

  let capturedRoot = null
  const zoomInPdf = () => { zoomInCount++ }
  const zoomOutPdf = () => { zoomOutCount++ }
  const zoomResetPdf = () => { zoomResetCount++ }
  const noop = () => {}
  const disposeZoomOverride = registerDocumentZoomOverride({
    zoomIn: zoomInPdf,
    zoomOut: zoomOutPdf,
    zoomReset: zoomResetPdf,
  })

  function TestPdfShortcuts() {
    const rootRef = useRef(null)
    useGlobalOfficeShortcutListener(true)
    usePdfViewShortcuts({
      rootRef,
      setLayoutMode: noop,
      toggleFit: noop,
      rotateBy: noop,
      focusPageInput: noop,
      zoomInPdf,
      zoomOutPdf,
      zoomResetPdf,
    })
    return createElement('div', {
      id: 'pdf-root',
      ref: (node) => {
        rootRef.current = node
        capturedRoot = node
      },
    })
  }

  let unmounted = false
  const unmount = async () => {
    if (!unmounted) {
      unmounted = true
      await act(async () => { root.unmount() })
    }
  }

  try {
    await act(async () => {
      root.render(createElement(TestPdfShortcuts))
    })
    assert.ok(capturedRoot, 'pdf-root should be mounted')

    await fn({
      dom,
      raf,
      rootEl: capturedRoot,
      wheelListenerOptions,
      getZoomInCount: () => zoomInCount,
      getZoomOutCount: () => zoomOutCount,
      getZoomResetCount: () => zoomResetCount,
      resetCounts: () => {
        zoomInCount = 0
        zoomOutCount = 0
        zoomResetCount = 0
        raf.resetCounts()
      },
      unmount,
    })
  } finally {
    disposeZoomOverride()
    await unmount()
    dom.window.HTMLElement.prototype.addEventListener = origAddEventListener
    restore()
  }
}

async function withPopupHarness(fn) {
  const { dom, raf, restore } = createDomEnv(
    '<div id="ancestor"><div id="host"></div></div><button id="outside" type="button">Outside</button>',
  )
  const { createRoot } = await import('react-dom/client')
  const host = dom.window.document.getElementById('host')
  const root = createRoot(host)

  const windowListenerOptions = []
  const origWinAdd = dom.window.addEventListener.bind(dom.window)
  dom.window.addEventListener = (type, listener, options) => {
    if (type === 'scroll' || type === 'resize') {
      windowListenerOptions.push({ type, options })
    }
    return origWinAdd(type, listener, options)
  }

  let triggerRect = { left: 100, top: 80, bottom: 112, width: 120, height: 32, right: 220 }
  const popupRect = { left: 0, top: 0, bottom: 200, width: 192, height: 200, right: 192 }
  let triggerRectReads = 0
  let popupRectReads = 0
  let renderCount = 0
  let api = null

  function TestToolbarPopup() {
    renderCount++
    const popup = useFixedToolbarPopup(192)
    api = popup

    return createElement(
      'div',
      null,
      createElement('button', {
        id: 'trigger',
        type: 'button',
        ref: (node) => {
          popup.triggerRef.current = node
          if (node && !node.__patched) {
            node.__patched = true
            node.getBoundingClientRect = () => {
              triggerRectReads++
              return { ...triggerRect }
            }
          }
        },
      }, 'Trigger'),
      popup.open && createElement('div', {
        id: 'popup',
        role: 'listbox',
        ref: (node) => {
          popup.popupRef.current = node
          if (node && !node.__patched) {
            node.__patched = true
            node.getBoundingClientRect = () => {
              popupRectReads++
              return { ...popupRect }
            }
          }
        },
      }, 'Popup'),
    )
  }

  let unmounted = false
  const unmount = async () => {
    if (!unmounted) {
      unmounted = true
      await act(async () => { root.unmount() })
    }
  }

  try {
    await act(async () => {
      root.render(createElement(TestToolbarPopup))
    })

    const openPopup = async () => {
      await act(async () => {
        api.toggle()
      })
      await act(async () => {
        raf.flush()
      })
    }

    const resetMetrics = () => {
      triggerRectReads = 0
      popupRectReads = 0
      renderCount = 0
      raf.resetCounts()
    }

    await fn({
      dom,
      raf,
      openPopup,
      resetMetrics,
      unmount,
      windowListenerOptions,
      getApi: () => api,
      getTriggerRectReads: () => triggerRectReads,
      getPopupRectReads: () => popupRectReads,
      getTotalRectReads: () => triggerRectReads + popupRectReads,
      getRenderCount: () => renderCount,
      setTriggerRect: (next) => { triggerRect = { ...triggerRect, ...next } },
    })
  } finally {
    await unmount()
    restore()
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

await runTest('usePdfViewShortcuts: 40-tick Ctrl+wheel burst coalesces trailing ticks to 1 commit per frame with synchronous preventDefault/stopPropagation', async () => {
  await withWheelHarness(async (h) => {
    assert.equal(h.wheelListenerOptions.length, 1, 'wheel listener should be registered once')
    assert.deepEqual(h.wheelListenerOptions[0], { passive: false }, 'wheel listener must preserve passive: false')

    let parentSawWheel = false
    const host = h.dom.window.document.getElementById('host')
    host.addEventListener('wheel', () => { parentSawWheel = true })

    await act(async () => {
      for (let i = 0; i < 40; i++) {
        const event = new h.dom.window.WheelEvent('wheel', {
          ctrlKey: true,
          deltaY: -100,
          bubbles: true,
          cancelable: true,
        })
        h.rootEl.dispatchEvent(event)
        assert.equal(event.defaultPrevented, true, `tick ${i} must synchronously call preventDefault()`)
      }
    })

    assert.equal(parentSawWheel, false, 'Ctrl+wheel must synchronously call stopPropagation()')
    assert.equal(h.getZoomInCount(), 1, 'leading-edge tick fires immediately while trailing ticks wait for rAF')
    assert.equal(h.raf.scheduledCount, 1, '39 trailing wheel ticks in one frame must schedule only 1 rAF')

    await act(async () => {
      h.raf.flushOnce()
    })

    assert.equal(h.getZoomInCount(), 2, '40-tick burst in one frame must coalesce to 1 leading + 1 trailing commit')
    assert.equal(h.getZoomOutCount(), 0, 'negative deltaY burst must not call zoomOutPdf')

    // 4 frames x 10 ticks = 40 ticks -> 1 leading (direction switch) + 4 coalesced frame commits
    h.resetCounts()
    for (let frame = 0; frame < 4; frame++) {
      await act(async () => {
        for (let tick = 0; tick < 10; tick++) {
          h.rootEl.dispatchEvent(new h.dom.window.WheelEvent('wheel', {
            metaKey: true,
            deltaY: 120,
            bubbles: true,
            cancelable: true,
          }))
        }
      })
      await act(async () => {
        h.raf.flushOnce()
      })
    }

    assert.equal(h.raf.scheduledCount, 4, '4 frames of ticks should schedule 4 rAFs')
    assert.equal(h.getZoomOutCount(), 5, '40-tick burst across 4 frames must coalesce to 1 leading + 4 frame commits')
  })
})

await runTest('usePdfViewShortcuts: ignores unmodified/zero-delta wheel events and sub-threshold opposing ticks', async () => {
  await withWheelHarness(async (h) => {
    const plainWheel = new h.dom.window.WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true })
    const zeroWheel = new h.dom.window.WheelEvent('wheel', { ctrlKey: true, deltaY: 0, bubbles: true, cancelable: true })
    await act(async () => {
      h.rootEl.dispatchEvent(plainWheel)
      h.rootEl.dispatchEvent(zeroWheel)
    })
    assert.equal(plainWheel.defaultPrevented, false, 'unmodified wheel must not be prevented')
    assert.equal(zeroWheel.defaultPrevented, false, 'deltaY === 0 wheel must not be prevented')
    assert.equal(h.raf.scheduledCount, 0, 'ignored wheel events must not schedule rAF')

    // Opposing sub-threshold trackpad ticks (< STANDARD_WHEEL_DELTA=40) reset rather than accumulate into a spurious zoom step
    await act(async () => {
      h.rootEl.dispatchEvent(new h.dom.window.WheelEvent('wheel', { ctrlKey: true, deltaY: -20, bubbles: true, cancelable: true }))
      h.rootEl.dispatchEvent(new h.dom.window.WheelEvent('wheel', { ctrlKey: true, deltaY: 20, bubbles: true, cancelable: true }))
    })
    await act(async () => {
      h.raf.flushOnce()
    })
    assert.equal(h.getZoomInCount(), 0, 'sub-threshold opposing ticks must not zoom in')
    assert.equal(h.getZoomOutCount(), 0, 'sub-threshold opposing ticks must not zoom out')
  })
})

await runTest('usePdfViewShortcuts: effect cleanup cancels pending wheel rAF and keyboard zoom shortcuts still work', async () => {
  await withWheelHarness(async (h) => {
    // Keyboard zoom shortcuts remain synchronous
    await act(async () => {
      h.dom.window.dispatchEvent(new h.dom.window.KeyboardEvent('keydown', { ctrlKey: true, key: '=', bubbles: true, cancelable: true }))
      h.dom.window.dispatchEvent(new h.dom.window.KeyboardEvent('keydown', { ctrlKey: true, key: '-', bubbles: true, cancelable: true }))
      h.dom.window.dispatchEvent(new h.dom.window.KeyboardEvent('keydown', { ctrlKey: true, key: '0', bubbles: true, cancelable: true }))
    })
    assert.equal(h.getZoomInCount(), 1, 'Ctrl+= must still invoke zoomInPdf')
    assert.equal(h.getZoomOutCount(), 1, 'Ctrl+- must still invoke zoomOutPdf')
    assert.equal(h.getZoomResetCount(), 1, 'Ctrl+0 must still invoke zoomResetPdf')

    h.resetCounts()
    await act(async () => {
      // First tick fires leading edge; second tick within cooldown schedules 1 pending rAF
      h.rootEl.dispatchEvent(new h.dom.window.WheelEvent('wheel', { ctrlKey: true, deltaY: -120, bubbles: true, cancelable: true }))
      h.rootEl.dispatchEvent(new h.dom.window.WheelEvent('wheel', { ctrlKey: true, deltaY: -120, bubbles: true, cancelable: true }))
    })
    assert.equal(h.getZoomInCount(), 1, 'leading-edge tick fires synchronously')
    assert.equal(h.raf.pendingCount, 1, 'trailing wheel tick should schedule 1 pending rAF')

    await h.unmount()
    assert.equal(h.raf.pendingCount, 0, 'unmount must cancel pending wheel rAF')
    assert.equal(h.raf.cancelledCount, 1, 'cancelAnimationFrame must be called on cleanup')

    await act(async () => {
      h.raf.flush()
    })
    assert.equal(h.getZoomInCount(), 1, 'cancelled wheel rAF must not invoke zoomInPdf after unmount')
  })
})

await runTest('useFixedToolbarPopup: registers passive resize and capture-passive scroll listeners, coalesces 40 scrolls with zero redundant state commits when geometry is unchanged', async () => {
  await withPopupHarness(async (h) => {
    await h.openPopup()
    const resizeReg = h.windowListenerOptions.find((entry) => entry.type === 'resize')
    const scrollReg = h.windowListenerOptions.find((entry) => entry.type === 'scroll')
    assert.deepEqual(resizeReg?.options, { passive: true }, 'resize listener must be passive')
    assert.deepEqual(scrollReg?.options, { capture: true, passive: true }, 'scroll listener must be capture + passive')

    const initialPosition = h.getApi().position
    assert.ok(initialPosition, 'initial popup position should be computed')
    h.resetMetrics()

    const ancestor = h.dom.window.document.getElementById('ancestor')
    await act(async () => {
      for (let i = 0; i < 40; i++) {
        ancestor.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: false }))
      }
    })

    assert.equal(h.getTotalRectReads(), 0, 'scroll events must defer getBoundingClientRect until rAF')
    assert.equal(h.raf.scheduledCount, 1, '40 scroll events in one frame must coalesce to 1 rAF')

    await act(async () => {
      h.raf.flushOnce()
    })

    assert.equal(h.getTriggerRectReads(), 1, 'coalesced rAF should read trigger rect once')
    assert.equal(h.getPopupRectReads(), 1, 'coalesced rAF should read popup rect once')
    assert.equal(h.getRenderCount(), 0, 'unchanged coordinates must not trigger redundant React re-renders')
    assert.equal(h.getApi().position, initialPosition, 'position object identity must be preserved when unchanged')
  })
})

await runTest('useFixedToolbarPopup: coalesces scroll + resize into 1 update when geometry changes, cancels pending rAF on close/unmount, and preserves Escape/outside dismissal', async () => {
  await withPopupHarness(async (h) => {
    await h.openPopup()
    h.resetMetrics()

    const ancestor = h.dom.window.document.getElementById('ancestor')
    h.setTriggerRect({ left: 180, top: 120, bottom: 152 })

    await act(async () => {
      for (let i = 0; i < 15; i++) {
        ancestor.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: false }))
      }
      h.dom.window.dispatchEvent(new h.dom.window.Event('resize'))
    })

    assert.equal(h.raf.scheduledCount, 1, 'scroll and resize in same frame must share 1 rAF')

    await act(async () => {
      h.raf.flushOnce()
    })

    assert.equal(h.getTotalRectReads(), 2, 'single coalesced update reads trigger and popup once')
    assert.equal(h.getRenderCount(), 1, 'changed coordinates trigger exactly 1 re-render')
    assert.deepEqual(h.getApi().position, { left: 180, top: 156, width: 192 })

    // Closing popup cancels pending reposition frame
    h.resetMetrics()
    await act(async () => {
      ancestor.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: false }))
    })
    assert.equal(h.raf.pendingCount, 1, 'scroll should queue 1 reposition rAF')

    await act(async () => {
      h.dom.window.document.dispatchEvent(new h.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.equal(h.getApi().open, false, 'Escape must still close popup')
    assert.equal(h.raf.cancelledCount, 1, 'closing popup must cancel pending reposition rAF')

    // Reopen, queue scroll rAF, and unmount
    await h.openPopup()
    h.resetMetrics()
    await act(async () => {
      ancestor.dispatchEvent(new h.dom.window.Event('scroll', { bubbles: false }))
    })
    assert.equal(h.raf.pendingCount, 1, 'scroll should queue 1 reposition rAF before unmount')

    await h.unmount()
    assert.equal(h.raf.pendingCount, 0, 'unmount must cancel pending reposition rAF')
    await act(async () => {
      h.raf.flush()
    })
    assert.equal(h.getTotalRectReads(), 0, 'cancelled reposition rAF must not read layout after unmount')
  })
})

await runTest('isBlockedShortcutTarget, usePdfEditShortcuts, and usePdfViewShortcuts block shortcuts while an aria-modal dialog is open even with focus outside', async () => {
  const { dom, restore } = createDomEnv('<div id="host"></div>')
  const { createRoot } = await import('react-dom/client')
  const host = dom.window.document.getElementById('host')
  const root = createRoot(host)

  const calls = []
  let pdfRootNode = null
  let pdfChildNode = null
  const disposeZoomOverride = registerDocumentZoomOverride({
    zoomIn: () => { calls.push('zoomIn'); return true },
    zoomOut: () => { calls.push('zoomOut'); return true },
    zoomReset: () => { calls.push('zoomReset'); return true },
  })

  function PdfModalGuardHarness() {
    const rootRef = useRef(null)
    useGlobalOfficeShortcutListener(true)
    usePdfEditShortcuts({
      rootRef,
      enabled: () => true,
      hasSelection: () => true,
      clearSelection: () => { calls.push('clearSelection') },
      removeSelectedAnnotation: () => { calls.push('delete') },
      toggleBold: () => { calls.push('bold') },
      toggleItalic: () => { calls.push('italic') },
      toggleUnderline: () => { calls.push('underline') },
      undoEdit: () => { calls.push('undo') },
      redoEdit: () => { calls.push('redo') },
    })
    usePdfViewShortcuts({
      rootRef,
      setLayoutMode: (mode) => { calls.push(`layout:${mode}`) },
      toggleFit: (fit) => { calls.push(`fit:${fit}`) },
      rotateBy: (angle) => { calls.push(`rotate:${angle}`) },
      focusPageInput: () => { calls.push('focusPage') },
      openFind: () => { calls.push('openFind') },
      isFindOpen: () => true,
      closeFind: () => { calls.push('closeFind') },
      zoomInPdf: () => { calls.push('zoomIn') },
      zoomOutPdf: () => { calls.push('zoomOut') },
      zoomResetPdf: () => { calls.push('zoomReset') },
    })
    return createElement(
      'div',
      {
        id: 'pdf-root',
        ref: (node) => {
          rootRef.current = node
          pdfRootNode = node
        },
      },
      createElement('div', {
        id: 'pdf-page',
        ref: (node) => { pdfChildNode = node },
      }),
    )
  }

  try {
    await act(async () => {
      root.render(createElement(PdfModalGuardHarness))
    })
    assert.ok(pdfRootNode && pdfChildNode, 'PDF harness nodes should mount')

    // 1. Without a modal, body and PDF viewer targets are not blocked
    assert.equal(isBlockedShortcutTarget(pdfRootNode, dom.window.document.body), false)
    assert.equal(isBlockedShortcutTarget(pdfRootNode, pdfChildNode), false)

    // 2. Mount an aria-modal="true" dialog while focus stays outside (body / PDF viewer)
    const modal = dom.window.document.createElement('div')
    modal.setAttribute('role', 'dialog')
    modal.setAttribute('aria-modal', 'true')
    dom.window.document.body.appendChild(modal)

    assert.equal(isBlockedShortcutTarget(pdfRootNode, dom.window.document.body), true, 'body must be blocked while modal is open')
    assert.equal(isBlockedShortcutTarget(pdfRootNode, dom.window.document), true, 'document must be blocked while modal is open')
    assert.equal(isBlockedShortcutTarget(pdfRootNode, pdfChildNode), true, 'PDF viewer child must be blocked while modal is open')

    for (const target of [dom.window.document.body, pdfChildNode]) {
      target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ctrlKey: true, bubbles: true, cancelable: true }))
      target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'R', code: 'KeyR', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))
      target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: '=', code: 'Equal', ctrlKey: true, bubbles: true, cancelable: true }))
      target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: '-', code: 'Minus', ctrlKey: true, bubbles: true, cancelable: true }))
      target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: '0', code: 'Digit0', ctrlKey: true, bubbles: true, cancelable: true }))
      target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }))
      target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    }
    assert.deepEqual(calls, [], 'no PDF edit or view shortcuts may fire while modal is open')

    // 3. Removing modal (even with a non-modal floating dialog present) resumes PDF shortcuts
    modal.remove()
    const nonModal = dom.window.document.createElement('div')
    nonModal.setAttribute('role', 'dialog')
    nonModal.setAttribute('aria-modal', 'false')
    dom.window.document.body.appendChild(nonModal)

    assert.equal(isBlockedShortcutTarget(pdfRootNode, dom.window.document.body), false)
    assert.equal(isBlockedShortcutTarget(pdfRootNode, pdfChildNode), false)

    dom.window.document.body.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ctrlKey: true, bubbles: true, cancelable: true }))
    dom.window.document.body.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'R', code: 'KeyR', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }))
    dom.window.document.body.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: '=', code: 'Equal', ctrlKey: true, bubbles: true, cancelable: true }))
    pdfChildNode.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }))

    assert.deepEqual(calls, ['openFind', 'rotate:90', 'zoomIn', 'delete'])
  } finally {
    disposeZoomOverride()
    await act(async () => {
      root.unmount()
    })
    restore()
  }
})

await runTest('useFixedToolbarPopup ignores IME composing Escape, stops Escape propagation, and yields layered Escape priority (popup > find bar > selection)', async () => {
  const { dom, raf, restore } = createDomEnv('<div id="host"></div>')
  const { createRoot } = await import('react-dom/client')
  const host = dom.window.document.getElementById('host')
  const root = createRoot(host)

  const calls = []
  let findOpen = true
  let popupApi = null
  let pdfRootNode = null
  let childEscapeCount = 0

  function LayeredEscapeHarness() {
    const rootRef = useRef(null)
    const popup = useFixedToolbarPopup(192)
    popupApi = popup

    usePdfEditShortcuts({
      rootRef,
      enabled: () => true,
      isFindOpen: () => findOpen,
      hasSelection: () => true,
      clearSelection: () => { calls.push('clearSelection') },
      removeSelectedAnnotation: () => {},
      toggleBold: () => {},
      toggleItalic: () => {},
      toggleUnderline: () => {},
      undoEdit: () => {},
      redoEdit: () => {},
    })

    usePdfViewShortcuts({
      rootRef,
      setLayoutMode: () => {},
      toggleFit: () => {},
      rotateBy: () => {},
      focusPageInput: () => {},
      isFindOpen: () => findOpen,
      closeFind: () => {
        findOpen = false
        calls.push('closeFind')
      },
      zoomInPdf: () => {},
      zoomOutPdf: () => {},
    })

    return createElement(
      'div',
      {
        id: 'pdf-root',
        ref: (node) => {
          rootRef.current = node
          pdfRootNode = node
        },
        onKeyDown: (event) => {
          if (event.key === 'Escape') childEscapeCount += 1
        },
      },
      createElement('button', {
        id: 'color-trigger',
        type: 'button',
        ref: (node) => {
          popup.triggerRef.current = node
          if (node) {
            node.getBoundingClientRect = () => ({ left: 100, top: 40, bottom: 72, width: 32, height: 32, right: 132 })
          }
        },
      }, 'Color'),
      popup.open && createElement(
        'div',
        {
          id: 'color-popup',
          role: 'listbox',
          'data-pdf-toolbar-popup': 'true',
          ref: (node) => {
            popup.popupRef.current = node
            if (node) {
              node.getBoundingClientRect = () => ({ left: 100, top: 76, bottom: 200, width: 192, height: 124, right: 292 })
            }
          },
        },
        createElement('button', { type: 'button', role: 'option', 'aria-selected': 'true' }, '#ff0000'),
      ),
    )
  }

  try {
    await act(async () => {
      root.render(createElement(LayeredEscapeHarness))
    })
    assert.ok(pdfRootNode && popupApi, 'layered Escape harness should mount')

    await act(async () => {
      popupApi.toggle()
      raf.flush()
    })
    assert.equal(popupApi.open, true, 'toolbar popup should be open')

    // IME composing Escape must be ignored by toolbar popup, find bar, and edit shortcuts.
    const imeEsc = new dom.window.KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true })
    await act(async () => {
      pdfRootNode.dispatchEvent(imeEsc)
    })
    assert.equal(popupApi.open, true, 'IME composing Escape must not close toolbar popup')
    assert.equal(findOpen, true, 'IME composing Escape must not close find bar')
    assert.deepEqual(calls, [], 'IME composing Escape must not fire closeFind or clearSelection')

    // 1st Escape: closes ONLY toolbar popup, stops propagation to React children, keeps find bar open and selection intact.
    childEscapeCount = 0
    const firstEsc = new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    await act(async () => {
      pdfRootNode.dispatchEvent(firstEsc)
      raf.flush()
    })
    assert.equal(popupApi.open, false, '1st Escape must close toolbar popup')
    assert.equal(firstEsc.defaultPrevented, true, '1st Escape must be defaultPrevented')
    assert.equal(childEscapeCount, 0, '1st Escape must stopPropagation before reaching target/bubble handlers')
    assert.equal(findOpen, true, '1st Escape must keep find bar open')
    assert.deepEqual(calls, [], '1st Escape must not close find bar or clear selection')

    // 2nd Escape: closes ONLY find bar, does not clear annotation selection.
    const secondEsc = new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    await act(async () => {
      pdfRootNode.dispatchEvent(secondEsc)
    })
    assert.equal(findOpen, false, '2nd Escape must close find bar')
    assert.deepEqual(calls, ['closeFind'], '2nd Escape must only call closeFind without clearSelection')

    // 3rd Escape: clears annotation selection.
    const thirdEsc = new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    await act(async () => {
      pdfRootNode.dispatchEvent(thirdEsc)
    })
    assert.deepEqual(calls, ['closeFind', 'clearSelection'], '3rd Escape must clear annotation selection')
  } finally {
    await act(async () => {
      root.unmount()
    })
    restore()
  }
})

if (failed > 0 || process.exitCode) {
  console.error(`\n${passed} passed, ${failed} failed`)
  process.exit(1)
}
console.log(`\n${passed} passed`)
