import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { act, createElement, useRef } from 'react'
import { createRoot } from 'react-dom/client'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function readSource(relPath: string): string {
  return fs.readFileSync(path.join(rootDir, relPath), 'utf8')
}

function installDomEnv() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  })
  class NoopObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const overrides: Record<string, unknown> = {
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
    MouseEvent: dom.window.MouseEvent,
    localStorage: dom.window.localStorage,
    ResizeObserver: NoopObserver,
    MutationObserver: dom.window.MutationObserver,
    requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const saved = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  return {
    dom,
    cleanup() {
      for (const [key, desc] of saved) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else delete (globalThis as Record<string, unknown>)[key]
      }
      dom.window.close()
    },
  }
}

async function testPdfShortcutsAndWheel() {
  const env = installDomEnv()
  const host = document.getElementById('root')!
  const root = createRoot(host)
  try {
    const { usePdfViewShortcuts } = await import('../src/lightweight-office/editors/use-pdf-shortcuts')
    const { registerDocumentZoomOverride } = await import('../src/components/layout/modules/document-zoom-bridge')
    const { useGlobalOfficeShortcutListener } = await import('../src/lib/office-shortcuts')
    const events: string[] = []
    const disposeZoomOverride = registerDocumentZoomOverride({
      zoomIn: () => events.push('zoomIn'),
      zoomOut: () => events.push('zoomOut'),
      zoomReset: () => events.push('zoomReset'),
    })

    function Harness() {
      const rootRef = useRef<HTMLDivElement>(null)
      useGlobalOfficeShortcutListener(true)
      usePdfViewShortcuts({
        rootRef,
        setLayoutMode: (layout) => events.push(`layout:${layout}`),
        toggleFit: (fit) => events.push(`fit:${fit}`),
        rotateBy: (angle) => events.push(`rotate:${angle}`),
        focusPageInput: () => events.push('focusPage'),
        zoomInPdf: () => events.push('zoomIn'),
        zoomOutPdf: () => events.push('zoomOut'),
        zoomResetPdf: () => events.push('zoomReset'),
      })
      return createElement(
        'div',
        { ref: rootRef, id: 'pdf-root' },
        createElement('input', { id: 'pdf-input', type: 'text' }),
        createElement('div', { id: 'pdf-page' }, 'page'),
      )
    }

    try {
    await act(async () => {
      root.render(createElement(Harness))
    })

    const pdfRoot = document.getElementById('pdf-root')!
    const pdfPage = document.getElementById('pdf-page')!
    const pdfInput = document.getElementById('pdf-input')!

    // Ctrl++ on US keyboard (shiftKey: true, key: '+') must zoom in and NEVER rotate.
    await act(async () => {
      pdfPage.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: '+', code: 'Equal', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }))
    })
    assert.deepEqual(events, ['zoomIn'], 'PDF Ctrl++ must zoom in without calling rotateBy')

    // Ctrl+=, Ctrl+NumpadAdd, Ctrl+-, Ctrl+0
    events.length = 0
    await act(async () => {
      pdfPage.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: '=', code: 'Equal', ctrlKey: true, bubbles: true, cancelable: true,
      }))
      pdfPage.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: '+', code: 'NumpadAdd', ctrlKey: true, bubbles: true, cancelable: true,
      }))
      pdfPage.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: '-', code: 'Minus', ctrlKey: true, bubbles: true, cancelable: true,
      }))
      pdfPage.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: '0', code: 'Digit0', ctrlKey: true, bubbles: true, cancelable: true,
      }))
    })
    assert.deepEqual(events, ['zoomIn', 'zoomIn', 'zoomOut', 'zoomReset'])

    // Ctrl+Shift+- and Ctrl+Shift+0 must be ignored (no zoom out, no zoom reset, no rotate).
    events.length = 0
    await act(async () => {
      pdfPage.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: '_', code: 'Minus', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }))
      pdfPage.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: ')', code: 'Digit0', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }))
    })
    assert.deepEqual(events, [], 'PDF Ctrl+Shift+- and Ctrl+Shift+0 must not trigger zoom or rotation')

    // Ctrl+Shift+R rotates +90, Ctrl+Alt+Shift+R rotates +270, blocked in editable input.
    events.length = 0
    await act(async () => {
      pdfPage.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: 'R', code: 'KeyR', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }))
      pdfPage.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: 'R', code: 'KeyR', ctrlKey: true, altKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }))
      pdfInput.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: 'R', code: 'KeyR', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }))
    })
    assert.deepEqual(events, ['rotate:90', 'rotate:270'])

    // PDF Ctrl+Wheel: fractional trackpad deltas accumulate to 1 step after 10x -10.
    events.length = 0
    await act(async () => {
      for (let i = 0; i < 9; i += 1) {
        pdfRoot.dispatchEvent(new window.WheelEvent('wheel', {
          deltaY: -10, deltaMode: 0, ctrlKey: true, bubbles: true, cancelable: true,
        }))
      }
    })
    assert.deepEqual(events, [], 'PDF must not fire zoomIn before accumulated trackpad delta reaches 1 step')

    await act(async () => {
      pdfRoot.dispatchEvent(new window.WheelEvent('wheel', {
        deltaY: -10, deltaMode: 0, ctrlKey: true, bubbles: true, cancelable: true,
      }))
    })
    assert.deepEqual(events, ['zoomIn'], 'PDF must fire one zoomIn step once trackpad delta reaches -1.0')

    // PDF Ctrl+Wheel direction reversal clears leftover delta immediately.
    events.length = 0
    await act(async () => {
      for (let i = 0; i < 5; i += 1) {
        pdfRoot.dispatchEvent(new window.WheelEvent('wheel', {
          deltaY: -15, deltaMode: 0, ctrlKey: true, bubbles: true, cancelable: true,
        }))
      }
      for (let i = 0; i < 7; i += 1) {
        pdfRoot.dispatchEvent(new window.WheelEvent('wheel', {
          deltaY: 15, deltaMode: 0, ctrlKey: true, bubbles: true, cancelable: true,
        }))
      }
    })
    assert.deepEqual(events, ['zoomOut'], 'PDF wheel direction reversal must discard leftover negative delta')

    // PDF Ctrl+Wheel idle timeout resets leftover delta.
    events.length = 0
    await act(async () => {
      for (let i = 0; i < 5; i += 1) {
        pdfRoot.dispatchEvent(new window.WheelEvent('wheel', {
          deltaY: -15, deltaMode: 0, ctrlKey: true, bubbles: true, cancelable: true,
        }))
      }
    })
    await new Promise((resolve) => setTimeout(resolve, 200))
    await act(async () => {
      for (let i = 0; i < 5; i += 1) {
        pdfRoot.dispatchEvent(new window.WheelEvent('wheel', {
          deltaY: -15, deltaMode: 0, ctrlKey: true, bubbles: true, cancelable: true,
        }))
      }
    })
    assert.deepEqual(events, [], 'PDF wheel idle timeout must clear accumulated delta')
    } finally {
      disposeZoomOverride()
    }
  } finally {
    await act(async () => {
      root.unmount()
    })
    env.cleanup()
  }
}

async function testExcelKeyboardWheelAndReset() {
  const env = installDomEnv()
  const host = document.getElementById('root')!
  const root = createRoot(host)
  try {
    const excelLayoutModulePath = '../src/lightweight-office/editors/use-excel-viewport-layout'
    const { useExcelViewportLayout } = await import(excelLayoutModulePath)
    const { useGlobalOfficeShortcutListener } = await import('../src/lib/office-shortcuts')
    const clicks: string[] = []
    let menuOpen = false

    const fakeSheets = [{ name: 'Sheet1' }] as never
    const t = ((key: string) => key) as never

    function Harness() {
      const shellRef = useRef<HTMLDivElement>(null)
      const workbookRef = useRef(null)
      const translationRef = useRef(t)
      useGlobalOfficeShortcutListener(true)
      useExcelViewportLayout({
        shellRef,
        sheets: fakeSheets,
        workbookRef,
        translationRef,
        fontLibraryReady: true,
        t,
      })
      return createElement('div', { ref: shellRef, id: 'excel-shell' })
    }

    await act(async () => {
      root.render(createElement(Harness))
    })

    const shell = document.getElementById('excel-shell')!
    const zoomContainer = document.createElement('div')
    zoomContainer.className = 'fortune-zoom-container'

    const zoomOutBtn = document.createElement('div')
    zoomOutBtn.className = 'fortune-zoom-button'
    zoomOutBtn.setAttribute('role', 'button')
    zoomOutBtn.addEventListener('click', () => clicks.push('out'))

    const zoomInBtn = document.createElement('div')
    zoomInBtn.className = 'fortune-zoom-button'
    zoomInBtn.setAttribute('role', 'button')
    zoomInBtn.addEventListener('click', () => clicks.push('in'))

    const ratioMenu = document.createElement('div')
    ratioMenu.className = 'fortune-zoom-ratio-menu'
    const renderMenu = () => {
      ratioMenu.innerHTML = ''
      if (!menuOpen) return
      const item100 = document.createElement('div')
      item100.className = 'fortune-zoom-ratio-item'
      item100.textContent = '100%'
      item100.addEventListener('click', () => {
        clicks.push('reset:100%')
        menuOpen = false
        renderMenu()
      })
      ratioMenu.appendChild(item100)
    }

    const ratioCurrent = document.createElement('div')
    ratioCurrent.className = 'fortune-zoom-ratio-current'
    ratioCurrent.textContent = '120%'
    ratioCurrent.addEventListener('click', () => {
      clicks.push('toggleMenu')
      menuOpen = !menuOpen
      renderMenu()
    })

    zoomContainer.append(zoomOutBtn, ratioCurrent, ratioMenu, zoomInBtn)
    const cell = document.createElement('div')
    cell.id = 'excel-cell'
    shell.append(cell, zoomContainer)

    // Keyboard zoom: Ctrl+=, Ctrl++, Ctrl+-, Ctrl+0 (when menu closed)
    await act(async () => {
      cell.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: '=', code: 'Equal', ctrlKey: true, bubbles: true, cancelable: true,
      }))
      cell.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: '+', code: 'Equal', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }))
      cell.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: '-', code: 'Minus', ctrlKey: true, bubbles: true, cancelable: true,
      }))
      cell.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: '0', code: 'Digit0', ctrlKey: true, bubbles: true, cancelable: true,
      }))
    })
    assert.deepEqual(clicks, ['in', 'in', 'out', 'toggleMenu', 'reset:100%'])

    // Ctrl+0 when menu is ALREADY OPEN must click 100% directly without toggling menu closed.
    clicks.length = 0
    menuOpen = true
    renderMenu()
    await act(async () => {
      cell.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: '0', code: 'Digit0', ctrlKey: true, bubbles: true, cancelable: true,
      }))
    })
    assert.deepEqual(clicks, ['reset:100%'], 'Excel zoomReset must not toggle an already-open preset menu closed')

    // Ctrl+Shift+- and Ctrl+Shift+0 must be ignored.
    clicks.length = 0
    await act(async () => {
      cell.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: '_', code: 'Minus', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }))
      cell.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: ')', code: 'Digit0', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }))
    })
    assert.deepEqual(clicks, [], 'Excel must ignore Ctrl+Shift+- and Ctrl+Shift+0')

    // Excel Ctrl+Wheel normalization & direction reversal.
    clicks.length = 0
    await act(async () => {
      for (let i = 0; i < 9; i += 1) {
        cell.dispatchEvent(new window.WheelEvent('wheel', {
          deltaY: -10, deltaMode: 0, ctrlKey: true, bubbles: true, cancelable: true,
        }))
      }
    })
    assert.deepEqual(clicks, [], 'Excel must accumulate fractional trackpad wheel deltas')
    await act(async () => {
      cell.dispatchEvent(new window.WheelEvent('wheel', {
        deltaY: -10, deltaMode: 0, ctrlKey: true, bubbles: true, cancelable: true,
      }))
    })
    assert.deepEqual(clicks, ['in'])

    // Direction reversal clears leftover delta.
    clicks.length = 0
    await act(async () => {
      for (let i = 0; i < 5; i += 1) {
        cell.dispatchEvent(new window.WheelEvent('wheel', {
          deltaY: -15, deltaMode: 0, ctrlKey: true, bubbles: true, cancelable: true,
        }))
      }
      for (let i = 0; i < 7; i += 1) {
        cell.dispatchEvent(new window.WheelEvent('wheel', {
          deltaY: 15, deltaMode: 0, ctrlKey: true, bubbles: true, cancelable: true,
        }))
      }
    })
    assert.deepEqual(clicks, ['out'], 'Excel wheel direction reversal must discard leftover delta')
  } finally {
    await act(async () => {
      root.unmount()
    })
    env.cleanup()
  }
}

async function testDocumentZoomShiftGuards() {
  const env = installDomEnv()
  const host = document.getElementById('root')!
  const root = createRoot(host)
  try {
    const documentZoomModulePath = '../src/components/layout/modules/DocumentZoom'
    const { DocumentZoom } = await import(documentZoomModulePath)
    const { useGlobalOfficeShortcutListener } = await import('../src/lib/office-shortcuts')
    function ZoomHarness() {
      useGlobalOfficeShortcutListener(true)
      return createElement(DocumentZoom, null, createElement('div', { id: 'body' }, 'doc'))
    }
    await act(async () => {
      root.render(createElement(ZoomHarness))
    })
    const zoomRoot = host.querySelector('.document-zoom-root')!
    assert.equal(zoomRoot.getAttribute('data-document-zoom'), '1')

    // Ctrl++ (shiftKey: true, key: '+') zooms in.
    await act(async () => {
      window.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: '+', code: 'Equal', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }))
    })
    assert.equal(zoomRoot.getAttribute('data-document-zoom'), '1.1')

    // Ctrl+Shift+- and Ctrl+Shift+0 are rejected.
    await act(async () => {
      window.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: '_', code: 'Minus', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }))
      window.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: ')', code: 'Digit0', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
      }))
    })
    assert.equal(zoomRoot.getAttribute('data-document-zoom'), '1.1', 'DocumentZoom must reject Ctrl+Shift+- and Ctrl+Shift+0')

    // Plain Ctrl+0 resets back to 1.
    await act(async () => {
      window.dispatchEvent(new window.KeyboardEvent('keydown', {
        key: '0', code: 'Digit0', ctrlKey: true, bubbles: true, cancelable: true,
      }))
    })
    assert.equal(zoomRoot.getAttribute('data-document-zoom'), '1')
  } finally {
    await act(async () => {
      root.unmount()
    })
    env.cleanup()
  }
}

function testPresentationWordAndToolbarContracts() {
  const presentation = readSource('src/lightweight-office/editors/PresentationViewer.tsx')
  assert.match(presentation, /normalizeWheelZoomDelta\(event\.deltaY,\s*event\.deltaMode\)/)
  assert.match(presentation, /accumulateWheelZoomDelta\(wheelZoomGesture,\s*delta\)/)
  assert.match(presentation, /consumeWheelZoomSteps\(wheelZoomGesture\.accumulatedDelta\)/)
  assert.match(presentation, /WHEEL_ZOOM_GESTURE_IDLE_MS/)
  assert.match(presentation, /registerDocumentZoomOverride\(/)
  assert.ok(!/event\.code === 'NumpadSubtract'/.test(presentation), 'PresentationViewer must not hardcode Ctrl+- keyboard zoom')

  const word = readSource('src/lightweight-office/editors/WordEditor.tsx')
  assert.match(word, /accumulateWheelZoomDelta\(wheelGesture,\s*delta\)/)
  assert.match(word, /WHEEL_ZOOM_GESTURE_IDLE_MS/)
  assert.match(word, /applyZoomWithAnchor\(nextPercent,\s*\{\s*x:\s*lastClientX,\s*y:\s*lastClientY\s*\}\)/)

  const pdfToolbar = readSource('src/lightweight-office/components/PdfToolbar.tsx')
  assert.match(pdfToolbar, /shortcut="Ctrl\+Shift\+R"/)
  assert.match(pdfToolbar, /shortcut="Ctrl\+Alt\+Shift\+R"/)
}

async function run() {
  await testPdfShortcutsAndWheel()
  await testExcelKeyboardWheelAndReset()
  await testDocumentZoomShiftGuards()
  testPresentationWordAndToolbarContracts()
  console.log('editor zoom standardization regression tests: ok')
}

run().catch((error) => {
  console.error(error)
  process.exit(1)
})
