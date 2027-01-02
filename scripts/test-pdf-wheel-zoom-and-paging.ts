import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function waitMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function run(): Promise<void> {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  })

  Object.defineProperty(dom.window.HTMLElement.prototype, 'isContentEditable', {
    configurable: true,
    get(this: HTMLElement) {
      return this.contentEditable === 'true' || this.getAttribute('contenteditable') === 'true'
    },
  })

  const env: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    KeyboardEvent: dom.window.KeyboardEvent,
    WheelEvent: dom.window.WheelEvent,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }

  const { act, createElement, useRef } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { usePdfViewShortcuts } = await import('../src/lightweight-office/editors/use-pdf-shortcuts')
  const { registerDocumentZoomOverride } = await import('../src/components/layout/modules/document-zoom-bridge')
  const { useGlobalOfficeShortcutListener } = await import('../src/lib/office-shortcuts')
  const { isZoomInKey, isZoomOutKey } = await import('../src/lightweight-office/pdf/pdf-viewer-utils')

  // 1. Verify Equal and Minus physical key codes match non-US keyboard layouts.
  assert.equal(
    isZoomInKey(new dom.window.KeyboardEvent('keydown', { key: 'Dead', code: 'Equal', ctrlKey: true })),
    true,
    'isZoomInKey should match event.code === Equal',
  )
  assert.equal(
    isZoomOutKey(new dom.window.KeyboardEvent('keydown', { key: 'ß', code: 'Minus', ctrlKey: true })),
    true,
    'isZoomOutKey should match event.code === Minus',
  )

  // 2. Verify PdfViewer.tsx wires scrollRef into usePdfViewShortcuts and makes scrollRef focusable.
  const pdfViewerSource = fs.readFileSync(
    path.join(repoRoot, 'src/lightweight-office/editors/PdfViewer.tsx'),
    'utf8',
  )
  assert.match(
    pdfViewerSource,
    /usePdfViewShortcuts\(\{[^}]*\bscrollRef\b[^}]*\}\)/,
    'PdfViewer.tsx must pass scrollRef to usePdfViewShortcuts',
  )
  assert.match(
    pdfViewerSource,
    /<div\s+ref=\{scrollRef\}\s+tabIndex=\{0\}\s+className="[^"]*outline-none[^"]*"/,
    'PdfViewer.tsx scrollRef container must have tabIndex={0} and outline-none',
  )

  // 3. Mount a lightweight harness around usePdfViewShortcuts to test wheel zoom and keyboard paging.
  let zoomPercent = 100
  let zoomInCalls = 0
  let zoomOutCalls = 0
  const zoomInPdf = () => {
    zoomInCalls += 1
    zoomPercent += 10
  }
  const zoomOutPdf = () => {
    zoomOutCalls += 1
    zoomPercent -= 10
  }
  const zoomResetPdf = () => {
    zoomPercent = 100
  }
  const disposeZoomOverride = registerDocumentZoomOverride({
    zoomIn: zoomInPdf,
    zoomOut: zoomOutPdf,
    zoomReset: zoomResetPdf,
  })

  function Harness() {
    const rootRef = useRef<HTMLDivElement>(null)
    const scrollRef = useRef<HTMLDivElement>(null)
    useGlobalOfficeShortcutListener(true)
    usePdfViewShortcuts({
      rootRef,
      scrollRef,
      setLayoutMode: () => {},
      toggleFit: () => {},
      rotateBy: () => {},
      focusPageInput: () => {},
      zoomInPdf,
      zoomOutPdf,
      zoomResetPdf,
    })
    return createElement(
      'div',
      { ref: rootRef, id: 'pdf-root' },
      createElement('button', { type: 'button', id: 'toolbar-fit-width' }, 'Fit Width'),
      createElement('input', { type: 'text', id: 'page-input' }),
      createElement('div', { className: 'pdf-annot-text', contentEditable: 'true', id: 'annot-editor' }),
      createElement('div', { ref: scrollRef, tabIndex: 0, id: 'pdf-scroller' }),
    )
  }

  const host = dom.window.document.getElementById('root')!
  const root = createRoot(host)

  try {
    await act(async () => {
      root.render(createElement(Harness))
    })
    const container = host.querySelector('#pdf-root') as HTMLDivElement | null
    const scroller = host.querySelector('#pdf-scroller') as HTMLDivElement | null
    assert.ok(container && scroller, 'harness root and scroll container should mount')
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 800 })
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 3000 })
    scroller.scrollTop = 0

    // 3a. Ten -4px Ctrl+Wheel events must NOT jump zoom from 100% to 200%.
    // Normalized delta is 10 * (-4 / 100) = -0.4 (< 1 step), so zoom stays at 100%.
    for (let i = 0; i < 10; i += 1) {
      const wheelEv = new dom.window.WheelEvent('wheel', {
        deltaY: -4,
        deltaMode: 0,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
      container.dispatchEvent(wheelEv)
      assert.equal(wheelEv.defaultPrevented, true, 'Ctrl+Wheel should preventDefault')
    }
    await waitMs(60)
    assert.equal(zoomInCalls, 0, 'ten -4px wheel events should not trigger a full zoom step')
    assert.equal(zoomPercent, 100, 'ten -4px wheel events should leave zoom at 100% (not 200%)')

    // 3b. Wait past the 160 ms idle reset so the -0.4 remainder clears.
    await waitMs(190)

    // 3c. A single standard mouse wheel notch (deltaY = -100) zooms in by 1 step (+10%).
    container.dispatchEvent(new dom.window.WheelEvent('wheel', {
      deltaY: -100,
      deltaMode: 0,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    }))
    await waitMs(50)
    assert.equal(zoomInCalls, 1, 'a single standard wheel notch should zoom in once')
    assert.equal(zoomPercent, 110, 'single wheel notch should zoom from 100% to 110%')

    // 3d. Reversing trackpad direction mid-gesture resets accumulatedDelta to 0.
    // Accumulate -0.8 (8 * -10px), then reverse with +100px (+1 step) -> should zoom out 1 step immediately.
    await waitMs(50)
    for (let i = 0; i < 8; i += 1) {
      container.dispatchEvent(new dom.window.WheelEvent('wheel', {
        deltaY: -10,
        deltaMode: 0,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }))
    }
    container.dispatchEvent(new dom.window.WheelEvent('wheel', {
      deltaY: 100,
      deltaMode: 0,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    }))
    await waitMs(50)
    assert.equal(zoomOutCalls, 1, 'reversing direction mid-gesture should reset prior delta and zoom out 1 step')
    assert.equal(zoomPercent, 100, 'zoom should return to 100% after reverse notch')

    // 4. Keyboard paging when focus is on document.body (e.g. after toolbar click).
    const step = Math.round(800 * 0.9) // 720
    const pageDownBody = new dom.window.KeyboardEvent('keydown', { key: 'PageDown', bubbles: true, cancelable: true })
    dom.window.document.body.dispatchEvent(pageDownBody)
    assert.equal(pageDownBody.defaultPrevented, true, 'PageDown on body should preventDefault')
    assert.equal(scroller.scrollTop, step, 'PageDown on body should scroll down by 90% of clientHeight')

    const pageDownAgain = new dom.window.KeyboardEvent('keydown', { key: 'PageDown', bubbles: true, cancelable: true })
    dom.window.document.getElementById('toolbar-fit-width')!.dispatchEvent(pageDownAgain)
    assert.equal(pageDownAgain.defaultPrevented, true, 'PageDown on toolbar button should preventDefault')
    assert.equal(scroller.scrollTop, step * 2, 'PageDown on toolbar button should scroll down again')

    const pageUpBody = new dom.window.KeyboardEvent('keydown', { key: 'PageUp', bubbles: true, cancelable: true })
    dom.window.document.body.dispatchEvent(pageUpBody)
    assert.equal(pageUpBody.defaultPrevented, true, 'PageUp on body should preventDefault')
    assert.equal(scroller.scrollTop, step, 'PageUp should scroll up by 90% of clientHeight')

    const endBody = new dom.window.KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true })
    dom.window.document.body.dispatchEvent(endBody)
    assert.equal(endBody.defaultPrevented, true, 'End on body should preventDefault')
    assert.equal(scroller.scrollTop, 3000, 'End should scroll to scrollHeight')

    const homeBody = new dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true })
    dom.window.document.body.dispatchEvent(homeBody)
    assert.equal(homeBody.defaultPrevented, true, 'Home on body should preventDefault')
    assert.equal(scroller.scrollTop, 0, 'Home should scroll to 0')

    // 5. Editable inputs, inline annotation editor, modal dialogs, terminal, and sidebars must NOT be hijacked.
    scroller.scrollTop = 500
    const pageInput = dom.window.document.getElementById('page-input')!
    const inputHome = new dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true })
    pageInput.dispatchEvent(inputHome)
    assert.equal(inputHome.defaultPrevented, false, 'Home in page input must not be intercepted')
    assert.equal(scroller.scrollTop, 500, 'Home in page input must not scroll PDF')

    const annotEditor = dom.window.document.getElementById('annot-editor')!
    const annotPageDown = new dom.window.KeyboardEvent('keydown', { key: 'PageDown', bubbles: true, cancelable: true })
    annotEditor.dispatchEvent(annotPageDown)
    assert.equal(annotPageDown.defaultPrevented, false, 'PageDown in contentEditable annotation must not be intercepted')
    assert.equal(scroller.scrollTop, 500, 'PageDown in contentEditable annotation must not scroll PDF')

    const sidebar = dom.window.document.createElement('aside')
    const sidebarBtn = dom.window.document.createElement('button')
    sidebar.appendChild(sidebarBtn)
    dom.window.document.body.appendChild(sidebar)
    const sidebarEnd = new dom.window.KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true })
    sidebarBtn.dispatchEvent(sidebarEnd)
    assert.equal(sidebarEnd.defaultPrevented, false, 'End in sidebar must not be intercepted')
    assert.equal(scroller.scrollTop, 500, 'End in sidebar must not scroll PDF')

    const modal = dom.window.document.createElement('div')
    modal.setAttribute('role', 'dialog')
    modal.setAttribute('aria-modal', 'true')
    const modalBtn = dom.window.document.createElement('button')
    modal.appendChild(modalBtn)
    dom.window.document.body.appendChild(modal)
    try {
      const modalPageDown = new dom.window.KeyboardEvent('keydown', { key: 'PageDown', bubbles: true, cancelable: true })
      modalBtn.dispatchEvent(modalPageDown)
      assert.equal(modalPageDown.defaultPrevented, false, 'PageDown in modal dialog must not be intercepted')
      assert.equal(scroller.scrollTop, 500, 'PageDown in modal dialog must not scroll PDF')
    } finally {
      modal.remove()
    }

    const terminal = dom.window.document.createElement('div')
    terminal.className = 'xterm'
    dom.window.document.body.appendChild(terminal)
    const termPageUp = new dom.window.KeyboardEvent('keydown', { key: 'PageUp', bubbles: true, cancelable: true })
    terminal.dispatchEvent(termPageUp)
    assert.equal(termPageUp.defaultPrevented, false, 'PageUp in terminal must not be intercepted')
    assert.equal(scroller.scrollTop, 500, 'PageUp in terminal must not scroll PDF')

    // 5b. PDF-internal navigation sidebar (tablist + outline tree) and annotation sidebar inside #pdf-root must NOT be hijacked.
    const navSidebar = dom.window.document.createElement('div')
    navSidebar.setAttribute('data-testid', 'pdf-navigation-sidebar')
    const tablist = dom.window.document.createElement('div')
    tablist.setAttribute('role', 'tablist')
    const tabBtn = dom.window.document.createElement('button')
    tabBtn.setAttribute('role', 'tab')
    tablist.appendChild(tabBtn)
    const outlineTree = dom.window.document.createElement('ul')
    outlineTree.setAttribute('role', 'tree')
    const outlineItem = dom.window.document.createElement('li')
    outlineItem.setAttribute('role', 'treeitem')
    outlineItem.setAttribute('tabindex', '0')
    outlineTree.appendChild(outlineItem)
    navSidebar.appendChild(tablist)
    navSidebar.appendChild(outlineTree)
    container.appendChild(navSidebar)

    const annotationSidebar = dom.window.document.createElement('aside')
    annotationSidebar.setAttribute('data-testid', 'pdf-annotation-sidebar')
    const annotationCard = dom.window.document.createElement('button')
    annotationSidebar.appendChild(annotationCard)
    container.appendChild(annotationSidebar)

    for (const [label, target] of [
      ['sidebar tablist', tabBtn],
      ['outline tree', outlineItem],
      ['annotation sidebar', annotationCard],
    ] as const) {
      for (const key of ['Home', 'End', 'PageUp', 'PageDown'] as const) {
        const navEvent = new dom.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
        target.dispatchEvent(navEvent)
        assert.equal(navEvent.defaultPrevented, false, `${key} in ${label} must not be intercepted`)
        assert.equal(scroller.scrollTop, 500, `${key} in ${label} must not scroll PDF`)
      }
    }
    navSidebar.remove()
    annotationSidebar.remove()

    // 6. Ctrl+Equal / Ctrl+Minus trigger zoomInPdf / zoomOutPdf via physical code.
    const zoomInBefore = zoomInCalls
    const zoomOutBefore = zoomOutCalls
    dom.window.document.body.dispatchEvent(
      new dom.window.KeyboardEvent('keydown', { key: 'Dead', code: 'Equal', ctrlKey: true, bubbles: true, cancelable: true }),
    )
    assert.equal(zoomInCalls, zoomInBefore + 1, 'Ctrl+Equal should trigger zoomInPdf')
    dom.window.document.body.dispatchEvent(
      new dom.window.KeyboardEvent('keydown', { key: 'ß', code: 'Minus', ctrlKey: true, bubbles: true, cancelable: true }),
    )
    assert.equal(zoomOutCalls, zoomOutBefore + 1, 'Ctrl+Minus should trigger zoomOutPdf')

    // 7. Unmounting cancels pending trailing wheel rAF/timers so no zoom callback fires after unmount.
    // First notch fires leading-edge synchronously (+1); immediate second notch queues trailing rAF,
    // which unmount must cancel.
    const zoomInBeforeUnmount = zoomInCalls
    container.dispatchEvent(new dom.window.WheelEvent('wheel', {
      deltaY: -100,
      deltaMode: 0,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    }))
    container.dispatchEvent(new dom.window.WheelEvent('wheel', {
      deltaY: -100,
      deltaMode: 0,
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    }))
    assert.equal(zoomInCalls, zoomInBeforeUnmount + 1, 'leading-edge notch fires once while second queues trailing rAF')
    await act(async () => {
      root.unmount()
    })
    await waitMs(60)
    assert.equal(zoomInCalls, zoomInBeforeUnmount + 1, 'unmount must cancel pending trailing wheel zoom flush')

    console.log('PDF wheel zoom accumulation and keyboard paging tests passed')
  } finally {
    disposeZoomOverride()
    await act(async () => {
      root.unmount()
    })
    for (const [key, desc] of saved) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete (globalThis as Record<string, unknown>)[key]
    }
    dom.window.close()
  }
}

run().catch((error) => {
  console.error(error)
  process.exit(1)
})
