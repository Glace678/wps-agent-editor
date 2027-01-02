import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import { act, createElement, useRef } from 'react'
import {
  EXCEL_TOOLBAR_POPUP_SELECTOR,
  shouldDeferExcelShellEscape,
  useExcelViewportLayout,
} from '../src/lightweight-office/editors/use-excel-viewport-layout'
import { useExcelFontPickers } from '../src/lightweight-office/editors/use-excel-font-pickers'
import type { Sheet } from '@fortune-sheet/core'

interface RafController {
  requestAnimationFrame: (cb: FrameRequestCallback) => number
  cancelAnimationFrame: (id: number) => void
  flush: (limit?: number) => number
}

function createRafController(): RafController {
  let nextId = 1
  const pending = new Map<number, FrameRequestCallback>()
  return {
    requestAnimationFrame: (cb) => {
      const id = nextId++
      pending.set(id, cb)
      return id
    },
    cancelAnimationFrame: (id) => {
      pending.delete(id)
    },
    flush: (limit = 10) => {
      let executed = 0
      for (let pass = 0; pass < limit && pending.size > 0; pass += 1) {
        const batch = [...pending.entries()]
        pending.clear()
        for (const [, cb] of batch) {
          executed += 1
          cb(16 * (pass + 1))
        }
      }
      return executed
    },
  }
}

async function flushMicrotasksAndTimers(ms = 20): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

async function withExcelDomHarness(
  fn: (ctx: {
    dom: InstanceType<typeof JSDOM>
    raf: RafController
    shell: HTMLDivElement
    overlay: HTMLDivElement
  }) => Promise<void>,
): Promise<void> {
  const dom = new JSDOM(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { url: 'http://localhost/' },
  )
  const raf = createRafController()
  dom.window.requestAnimationFrame = raf.requestAnimationFrame
  dom.window.cancelAnimationFrame = raf.cancelAnimationFrame

  class FakeResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }

  Object.defineProperty(dom.window, 'ResizeObserver', {
    configurable: true,
    writable: true,
    value: FakeResizeObserver,
  })
  if (!dom.window.HTMLElement.prototype.scrollIntoView) {
    dom.window.HTMLElement.prototype.scrollIntoView = () => {}
  }
  ;(dom.window.HTMLElement.prototype as unknown as Record<string, unknown>).attachEvent = () => {}
  ;(dom.window.HTMLElement.prototype as unknown as Record<string, unknown>).detachEvent = () => {}
  if (dom.window.HTMLCanvasElement) {
    dom.window.HTMLCanvasElement.prototype.getContext = (() => null) as unknown as typeof HTMLCanvasElement.prototype.getContext
  }

  const env: Record<string, unknown> = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    Node: dom.window.Node,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
    AbortController: dom.window.AbortController,
    AbortSignal: dom.window.AbortSignal,
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: FakeResizeObserver,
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

  let shellEl: HTMLDivElement | null = null
  let overlayEl: HTMLDivElement | null = null
  const mockSheets = [{ name: 'Sheet1', celldata: [] }] as unknown as Sheet[]
  const translate = ((key: string) => key) as unknown as Parameters<typeof useExcelViewportLayout>[0]['t']

  function ExcelShellHarness() {
    const shellRef = useRef<HTMLDivElement | null>(null)
    const workbookRef = useRef(null)
    const translationRef = useRef(translate)

    useExcelViewportLayout({
      shellRef,
      sheets: mockSheets,
      workbookRef,
      translationRef,
      fontLibraryReady: true,
      t: translate,
    })
    useExcelFontPickers({
      shellRef,
      fontLibraryReady: true,
      sheets: mockSheets,
      fontFaces: [],
      workbookRef,
      language: 'zh-CN',
      t: translate,
    })

    return createElement(
      'div',
      {
        className: 'excel-editor-shell',
        'data-testid': 'excel-editor-shell',
        ref: (node: HTMLDivElement | null): void => {
          shellRef.current = node
          shellEl = node
        },
      },
      createElement('div', {
        className: 'fortune-sheet-overlay',
        tabIndex: 0,
        ref: (node: HTMLDivElement | null): void => {
          overlayEl = node
        },
      }),
    )
  }

  try {
    await act(async () => {
      root.render(createElement(ExcelShellHarness))
    })
    await act(async () => {
      raf.flush()
    })
    assert.ok(shellEl, 'Excel shell must mount')
    assert.ok(overlayEl, 'Excel overlay must mount')
    await fn({ dom, raf, shell: shellEl, overlay: overlayEl })
  } finally {
    await act(async () => {
      root.unmount()
    })
    for (const [key, desc] of saved) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc)
      } else {
        delete (globalThis as Record<string, unknown>)[key]
      }
    }
    dom.window.close()
  }
}

function mountSearchReplaceDialog(
  doc: Document,
  shell: HTMLElement,
): { dialog: HTMLDivElement; closeCount: () => number } {
  let closed = 0
  const dialog = doc.createElement('div')
  dialog.id = 'fortune-search-replace'
  const closeBtn = doc.createElement('div')
  closeBtn.className = 'icon-close fortune-modal-dialog-icon-close'
  closeBtn.addEventListener('click', () => {
    closed += 1
    dialog.remove()
  })
  const searchInput = doc.createElement('input')
  searchInput.type = 'text'
  dialog.append(closeBtn, searchInput)
  shell.appendChild(dialog)
  return { dialog, closeCount: () => closed }
}

function mountFontDropdown(
  doc: Document,
  shell: HTMLElement,
): { container: HTMLDivElement; popup: HTMLDivElement; closeCount: () => number } {
  let closed = 0
  const container = doc.createElement('div')
  container.className = 'fortune-toobar-combo-container'

  const button = doc.createElement('div')
  button.className = 'fortune-toolbar-combo-button'
  button.setAttribute('aria-label', 'Font')
  const comboText = doc.createElement('span')
  comboText.className = 'fortune-toolbar-combo-text'
  comboText.textContent = 'Arial'
  button.appendChild(comboText)

  const arrow = doc.createElement('div')
  arrow.className = 'fortune-toolbar-combo-arrow'
  arrow.addEventListener('click', () => {
    closed += 1
    popup.remove()
  })

  const popup = doc.createElement('div')
  popup.className = 'fortune-toolbar-combo-popup'
  const select = doc.createElement('div')
  select.className = 'fortune-toolbar-select'
  for (const fontName of ['Arial', 'SimSun', 'Microsoft YaHei']) {
    const opt = doc.createElement('div')
    opt.className = 'fortune-toolbar-select-option'
    opt.textContent = fontName
    select.appendChild(opt)
  }
  popup.appendChild(select)
  container.append(button, arrow, popup)
  shell.appendChild(container)
  return { container, popup, closeCount: () => closed }
}

function mountFontSizeDropdown(
  doc: Document,
  shell: HTMLElement,
): { container: HTMLDivElement; popup: HTMLDivElement; closeCount: () => number } {
  let closed = 0
  const container = doc.createElement('div')
  container.className = 'fortune-toobar-combo-container'

  const button = doc.createElement('div')
  button.className = 'fortune-toolbar-combo-button'
  button.setAttribute('aria-label', 'Font Size')
  const comboText = doc.createElement('span')
  comboText.className = 'fortune-toolbar-combo-text'
  comboText.textContent = '11'
  button.appendChild(comboText)

  const arrow = doc.createElement('div')
  arrow.className = 'fortune-toolbar-combo-arrow'
  arrow.addEventListener('click', () => {
    closed += 1
    popup.remove()
  })

  const popup = doc.createElement('div')
  popup.className = 'fortune-toolbar-combo-popup'
  const select = doc.createElement('div')
  select.className = 'fortune-toolbar-select'
  for (const size of ['10', '11', '12']) {
    const opt = doc.createElement('div')
    opt.className = 'fortune-toolbar-select-option'
    opt.textContent = size
    select.appendChild(opt)
  }
  popup.appendChild(select)
  container.append(button, arrow, popup)
  shell.appendChild(container)
  return { container, popup, closeCount: () => closed }
}

function mountColorPickerPopup(
  doc: Document,
  shell: HTMLElement,
): { container: HTMLDivElement; colorBox: HTMLDivElement; closeCount: () => number } {
  let closed = 0
  const container = doc.createElement('div')
  container.className = 'fortune-toobar-combo-container'

  const arrow = doc.createElement('div')
  arrow.className = 'fortune-toolbar-combo-arrow'
  arrow.addEventListener('click', () => {
    closed += 1
    colorBox.remove()
  })

  const colorBox = doc.createElement('div')
  colorBox.id = 'fortune-custom-color'
  container.append(arrow, colorBox)
  shell.appendChild(container)
  return { container, colorBox, closeCount: () => closed }
}

async function main(): Promise<void> {
  // 1. Font search popup + non-modal #fortune-search-replace:
  //    1st Escape closes only the font popup; 2nd Escape closes #fortune-search-replace and restores grid focus.
  await withExcelDomHarness(async ({ dom, raf, shell, overlay }) => {
  const doc = dom.window.document
  const search = mountSearchReplaceDialog(doc, shell)
  const font = mountFontDropdown(doc, shell)
  await flushMicrotasksAndTimers()
  await act(async () => { raf.flush() })

  assert.equal(search.dialog.getAttribute('aria-modal'), 'false')
  assert.equal(font.popup.getAttribute('data-excel-toolbar-popup'), 'true')
  const searchInput = font.popup.querySelector<HTMLInputElement>('[data-testid="excel-font-search"]')
  assert.ok(searchInput, 'font search input should be mounted')
  searchInput.focus()

  // IME composing Escape inside font search input must close neither popup nor search dialog.
  const imeEscape = new dom.window.KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
    isComposing: true,
  })
  searchInput.dispatchEvent(imeEscape)
  assert.equal(font.closeCount(), 0, 'IME Escape must not close font popup')
  assert.equal(search.closeCount(), 0, 'IME Escape must not close #fortune-search-replace')
  assert.ok(font.popup.isConnected)
  assert.ok(search.dialog.isConnected)

  // 1st real Escape: closes only font dropdown, keeps #fortune-search-replace open.
  const firstEscape = new dom.window.KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
  })
  searchInput.dispatchEvent(firstEscape)
  await flushMicrotasksAndTimers()
  await act(async () => { raf.flush() })

  assert.equal(font.closeCount(), 1, '1st Escape should close font popup')
  assert.equal(font.popup.isConnected, false, 'font popup should be detached after 1st Escape')
  assert.equal(search.closeCount(), 0, '1st Escape must NOT close #fortune-search-replace')
  assert.equal(search.dialog.isConnected, true, '#fortune-search-replace must stay open after 1st Escape')

  // 2nd Escape: closes #fortune-search-replace and restores focus to worksheet overlay.
  const secondEscape = new dom.window.KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
  })
  overlay.dispatchEvent(secondEscape)
  assert.equal(search.closeCount(), 1, '2nd Escape should close #fortune-search-replace')
  assert.equal(search.dialog.isConnected, false, '#fortune-search-replace should be detached after 2nd Escape')
  assert.equal(doc.activeElement, overlay, 'worksheet overlay should regain focus after closing #fortune-search-replace')
})

// 2. Font-size dropdown + #fortune-search-replace:
//    1st Escape closes only font-size dropdown; 2nd Escape closes #fortune-search-replace.
await withExcelDomHarness(async ({ dom, raf, shell, overlay }) => {
  const doc = dom.window.document
  const search = mountSearchReplaceDialog(doc, shell)
  const fontSize = mountFontSizeDropdown(doc, shell)
  await flushMicrotasksAndTimers()
  await act(async () => { raf.flush() })

  assert.equal(fontSize.popup.getAttribute('data-excel-toolbar-popup'), 'true')
  const option = fontSize.popup.querySelector<HTMLElement>('.fortune-toolbar-select-option')
  assert.ok(option, 'font-size option should exist')
  option.focus()

  option.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
  }))
  await flushMicrotasksAndTimers()
  await act(async () => { raf.flush() })

  assert.equal(fontSize.closeCount(), 1, '1st Escape should close font-size dropdown')
  assert.equal(search.closeCount(), 0, '1st Escape must not close #fortune-search-replace')
  assert.equal(search.dialog.isConnected, true)

  overlay.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
  }))
  assert.equal(search.closeCount(), 1, '2nd Escape should close #fortune-search-replace')
  assert.equal(doc.activeElement, overlay)
})

// 3. ExcelCircularColorPicker + #fortune-search-replace:
//    1st Escape closes only color picker; 2nd Escape closes #fortune-search-replace and restores focus.
await withExcelDomHarness(async ({ dom, raf, shell, overlay }) => {
  const doc = dom.window.document
  const search = mountSearchReplaceDialog(doc, shell)
  const colorPicker = mountColorPickerPopup(doc, shell)
  await flushMicrotasksAndTimers()
  await act(async () => { raf.flush() })

  assert.equal(colorPicker.colorBox.getAttribute('data-excel-toolbar-popup'), 'true')
  const pickerRoot = colorPicker.colorBox.querySelector<HTMLElement>('.excel-circular-color-picker')
  assert.ok(pickerRoot, 'ExcelCircularColorPicker root should be mounted')
  assert.equal(pickerRoot.getAttribute('data-excel-toolbar-popup'), 'true')

  const hexInput = pickerRoot.querySelector<HTMLInputElement>('.excel-color-hex-input')
  assert.ok(hexInput, 'color picker hex input should exist')
  hexInput.focus()

  await act(async () => {
    hexInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    }))
  })
  await flushMicrotasksAndTimers()
  await act(async () => { raf.flush() })

  assert.equal(colorPicker.closeCount(), 1, '1st Escape should close ExcelCircularColorPicker')
  assert.equal(colorPicker.colorBox.isConnected, false)
  assert.equal(search.closeCount(), 0, '1st Escape must not close #fortune-search-replace while color picker is open')
  assert.equal(search.dialog.isConnected, true)

  overlay.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
  }))
  assert.equal(search.closeCount(), 1, '2nd Escape should close #fortune-search-replace')
  assert.equal(doc.activeElement, overlay)
})

// 4. Edge case: real .fortune-modal-container modal takes priority over residual toolbar popup marker.
await withExcelDomHarness(async ({ dom, raf, shell }) => {
  const doc = dom.window.document
  const stalePopup = doc.createElement('div')
  stalePopup.setAttribute('data-excel-toolbar-popup', 'true')
  shell.appendChild(stalePopup)

  let modalClosed = 0
  const modalContainer = doc.createElement('div')
  modalContainer.className = 'fortune-modal-container'
  const dialog = doc.createElement('div')
  dialog.className = 'fortune-dialog'
  const modalClose = doc.createElement('div')
  modalClose.className = 'fortune-modal-dialog-icon-close'
  modalClose.addEventListener('click', () => {
    modalClosed += 1
    modalContainer.remove()
  })
  dialog.appendChild(modalClose)
  modalContainer.appendChild(dialog)
  shell.appendChild(modalContainer)
  await flushMicrotasksAndTimers()
  await act(async () => { raf.flush() })

  assert.equal(
    shouldDeferExcelShellEscape(shell, { target: stalePopup }),
    false,
    'open .fortune-modal-container modal must override toolbar popup deferral',
  )

  stalePopup.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
  }))
  assert.equal(modalClosed, 1, 'Escape must close .fortune-modal-container modal even with residual toolbar popup')
  assert.equal(modalContainer.isConnected, false)
})

// 5. Edge case: defaultPrevented Escape is ignored by shell; standalone #fortune-search-replace still closes on Escape.
await withExcelDomHarness(async ({ dom, raf, shell, overlay }) => {
  const doc = dom.window.document
  const search = mountSearchReplaceDialog(doc, shell)
  await flushMicrotasksAndTimers()
  await act(async () => { raf.flush() })

  const preventedEscape = new dom.window.KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
  })
  preventedEscape.preventDefault()
  overlay.dispatchEvent(preventedEscape)
  assert.equal(search.closeCount(), 0, 'defaultPrevented Escape must not close #fortune-search-replace')

  // Hidden toolbar popup marker must not block Escape from closing #fortune-search-replace.
  const hiddenPopup = doc.createElement('div')
  hiddenPopup.setAttribute('data-excel-toolbar-popup', 'true')
  hiddenPopup.hidden = true
  shell.appendChild(hiddenPopup)
  assert.equal(EXCEL_TOOLBAR_POPUP_SELECTOR, '[data-excel-toolbar-popup="true"]')
  assert.equal(shouldDeferExcelShellEscape(shell, { target: overlay }), false)

  const searchInput = search.dialog.querySelector<HTMLInputElement>('input')
  assert.ok(searchInput, 'search dialog input should exist')
  searchInput.focus()
  assert.equal(doc.activeElement, searchInput)

  searchInput.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
  }))
  await act(async () => { raf.flush() })
  assert.equal(search.closeCount(), 1, 'standalone #fortune-search-replace should close on Escape')
  assert.equal(doc.activeElement, overlay)
})

  console.log('test-excel-escape-toolbar-popups: all assertions passed')
}

main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
