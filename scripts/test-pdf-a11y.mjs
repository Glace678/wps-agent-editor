import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { act, createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { PdfPageOrganizer } from '../src/lightweight-office/editors/PdfPageOrganizer.tsx'
import { PdfPageImageLayer } from '../src/lightweight-office/editors/PdfPageTextLayers.tsx'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function srgbToLinear(channel255) {
  const s = channel255 / 255
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

function contrastRatio(rgbA, rgbB) {
  const lum = (rgb) =>
    0.2126 * srgbToLinear(rgb[0]) + 0.7152 * srgbToLinear(rgb[1]) + 0.0722 * srgbToLinear(rgb[2])
  const l1 = Math.max(lum(rgbA), lum(rgbB))
  const l2 = Math.min(lum(rgbA), lum(rgbB))
  return (l1 + 0.05) / (l2 + 0.05)
}

async function withDom(fn) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  const prevHTMLElement = globalThis.HTMLElement
  const prevElement = globalThis.Element
  const prevNode = globalThis.Node
  const prevKeyboardEvent = globalThis.KeyboardEvent
  const prevMouseEvent = globalThis.MouseEvent
  const prevEvent = globalThis.Event
  const prevActEnv = globalThis.IS_REACT_ACT_ENVIRONMENT

  dom.window.HTMLElement.prototype.scrollIntoView = () => {}
  dom.window.HTMLElement.prototype.attachEvent = () => {}
  dom.window.HTMLElement.prototype.detachEvent = () => {}

  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
    Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  })

  try {
    await fn(dom)
  } finally {
    Object.assign(globalThis, {
      window: prevWindow,
      document: prevDocument,
      HTMLElement: prevHTMLElement,
      Element: prevElement,
      Node: prevNode,
      KeyboardEvent: prevKeyboardEvent,
      MouseEvent: prevMouseEvent,
      Event: prevEvent,
      IS_REACT_ACT_ENVIRONMENT: prevActEnv,
    })
    dom.window.close()
  }
}

async function testPdfPageOrganizerA11y() {
  await withDom(async (dom) => {
    const container = dom.window.document.getElementById('root')
    const root = createRoot(container)
    const wentToPages = []
    const pages = [
      { index: 0, width: 595, height: 842, rotation: 0 },
      { index: 1, width: 595, height: 842, rotation: 0 },
      { index: 2, width: 595, height: 842, rotation: 0 },
      { index: 3, width: 595, height: 842, rotation: 0 },
    ]

    function Harness() {
      const [selectedPages, setSelectedPages] = useState([0])
      const [currentPage, setCurrentPage] = useState(1)
      return createElement(PdfPageOrganizer, {
        pages,
        currentPage,
        selectedPages,
        canAssemble: true,
        busy: false,
        clientRef: { current: null },
        thumbnailVersion: 0,
        rotation: 0,
        onSelectPages: setSelectedPages,
        onGoToPage: (n) => {
          wentToPages.push(n)
          setCurrentPage(n)
        },
        onInsertBlankPage: () => {},
        onMergePdf: () => {},
        onRotatePages: () => {},
        onDeletePages: () => {},
        onReorderPages: () => {},
        onExportPages: () => {},
      })
    }

    await act(async () => {
      root.render(createElement(Harness))
    })

    const listbox = container.querySelector('[role="listbox"]')
    assert.ok(listbox, 'PdfPageOrganizer must render a role="listbox" container')
    assert.equal(listbox.getAttribute('aria-multiselectable'), 'true')
    assert.ok((listbox.getAttribute('aria-label') ?? '').trim().length > 0)

    const cards = Array.from(listbox.querySelectorAll('[role="option"]'))
    assert.equal(cards.length, 4)
    assert.equal(cards[0].getAttribute('tabindex'), '0')
    assert.equal(cards[1].getAttribute('tabindex'), '-1')
    assert.equal(cards[2].getAttribute('tabindex'), '-1')
    assert.equal(cards[3].getAttribute('tabindex'), '-1')
    assert.equal(cards[0].getAttribute('aria-selected'), 'true')
    assert.ok((cards[0].getAttribute('aria-label') ?? '').includes('1'))
    assert.match(cards[0].className, /focus-visible:ring-2/)

    // ArrowDown moves focus and selection to page 2
    await act(async () => {
      cards[0].focus()
      cards[0].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    assert.equal(dom.window.document.activeElement, cards[1])
    assert.equal(cards[0].getAttribute('tabindex'), '-1')
    assert.equal(cards[1].getAttribute('tabindex'), '0')
    assert.equal(cards[1].getAttribute('aria-selected'), 'true')
    assert.equal(cards[0].getAttribute('aria-selected'), 'false')
    assert.equal(wentToPages[wentToPages.length - 1], 2)

    // Shift+ArrowDown extends range selection to pages 2 and 3
    await act(async () => {
      cards[1].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', shiftKey: true, bubbles: true, cancelable: true }))
    })
    assert.equal(dom.window.document.activeElement, cards[2])
    assert.equal(cards[1].getAttribute('aria-selected'), 'true')
    assert.equal(cards[2].getAttribute('aria-selected'), 'true')

    // End moves to last page, Home moves to first page
    await act(async () => {
      cards[2].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
    })
    assert.equal(dom.window.document.activeElement, cards[3])
    assert.equal(cards[3].getAttribute('aria-selected'), 'true')

    await act(async () => {
      cards[3].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
    })
    assert.equal(dom.window.document.activeElement, cards[0])
    assert.equal(cards[0].getAttribute('aria-selected'), 'true')

    // Ctrl+ArrowDown moves focus without clearing selection, then Ctrl+Space toggles multi-selection
    await act(async () => {
      cards[0].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', ctrlKey: true, bubbles: true, cancelable: true }))
    })
    assert.equal(dom.window.document.activeElement, cards[1])
    assert.equal(cards[0].getAttribute('aria-selected'), 'true')
    assert.equal(cards[1].getAttribute('aria-selected'), 'false')

    await act(async () => {
      cards[1].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: ' ', ctrlKey: true, bubbles: true, cancelable: true }))
    })
    assert.equal(cards[0].getAttribute('aria-selected'), 'true')
    assert.equal(cards[1].getAttribute('aria-selected'), 'true')

    // Plain Enter narrows selection to focused page
    await act(async () => {
      cards[1].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.equal(cards[0].getAttribute('aria-selected'), 'false')
    assert.equal(cards[1].getAttribute('aria-selected'), 'true')

    // All 10 icon-only buttons (6 toolbar + 4 per-card on page 1) have aria-label and focus-visible ring
    const tenTestIds = [
      'pdf-organizer-insert-blank',
      'pdf-organizer-merge-pdf',
      'pdf-organizer-rotate',
      'pdf-organizer-delete',
      'pdf-organizer-export-pdf',
      'pdf-organizer-export-png',
      'pdf-organizer-move-up-1',
      'pdf-organizer-move-down-1',
      'pdf-organizer-rotate-1',
      'pdf-organizer-delete-1',
    ]
    for (const testId of tenTestIds) {
      const btn = container.querySelector(`[data-testid="${testId}"]`)
      assert.ok(btn, `Expected organizer button ${testId}`)
      assert.ok((btn.getAttribute('aria-label') ?? '').trim().length > 0, `${testId} must have non-empty aria-label`)
      assert.match(btn.className, /focus-visible:ring-2/, `${testId} must include focus-visible ring style`)
    }

    // Unloaded page placeholder must not use text-muted-foreground on white thumbnail paper
    const placeholder = container.querySelector('[data-testid="pdf-organizer-page-placeholder-1"]')
    assert.ok(placeholder, 'Expected unloaded page number placeholder')
    assert.doesNotMatch(placeholder.className, /text-muted-foreground/)
    assert.match(placeholder.className, /text-slate-600/)
    // Tailwind slate-600 (#475569) on white (#ffffff) contrast >= 4.5:1
    const ratio = contrastRatio([0x47, 0x55, 0x69], [0xff, 0xff, 0xff])
    assert.ok(ratio >= 4.5, `Expected placeholder contrast >= 4.5, got ${ratio.toFixed(2)}`)

    await act(async () => {
      root.unmount()
    })
  })
}

async function testPdfPageImageLayerA11y() {
  await withDom(async (dom) => {
    const container = dom.window.document.getElementById('root')
    const root = createRoot(container)
    let selectedCalls = 0
    let replaceCalls = 0
    let deleteCalls = 0

    function Harness() {
      const [selected, setSelected] = useState(null)
      return createElement(PdfPageImageLayer, {
        pageIndex: 0,
        images: [{ x: 0.1, y: 0.1, width: 0.3, height: 0.2 }],
        selectedIndex: selected,
        imageLabel: 'Image',
        deleteLabel: 'Delete',
        replaceLabel: 'Replace Image',
        onSelect: (idx) => {
          selectedCalls += 1
          setSelected(idx)
        },
        onReplace: () => { replaceCalls += 1 },
        onDelete: () => { deleteCalls += 1 },
      })
    }

    await act(async () => {
      root.render(createElement(Harness))
    })

    const hitTarget = container.querySelector('[data-pdf-page-image="0-0"]')
    assert.ok(hitTarget, 'Expected image hit target')
    assert.equal(hitTarget.getAttribute('role'), 'button')
    assert.equal(hitTarget.getAttribute('tabindex'), '0')
    assert.equal(hitTarget.getAttribute('aria-pressed'), 'false')
    assert.equal(hitTarget.parentElement?.getAttribute('role'), 'group')

    // Activate via Enter
    await act(async () => {
      hitTarget.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.equal(selectedCalls, 1)
    assert.equal(hitTarget.getAttribute('aria-pressed'), 'true')

    // Activate via Space as well
    await act(async () => {
      hitTarget.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }))
    })
    assert.equal(selectedCalls, 2)

    // Zero nested interactive controls inside [data-pdf-page-image]
    const nestedInteractive = hitTarget.querySelectorAll('button, [role="button"], a[href], input, select, textarea')
    assert.equal(nestedInteractive.length, 0, 'Image hit target must not nest interactive controls')

    // Sibling replace and delete buttons have explicit aria-label and focus-visible rings
    const replaceBtn = container.querySelector('[data-testid="pdf-page-image-replace-btn"]')
    const deleteBtn = container.querySelector('[data-testid="pdf-page-image-delete-btn"]')
    assert.ok(replaceBtn && deleteBtn, 'Expected sibling Replace and Delete buttons')
    assert.equal(hitTarget.contains(replaceBtn), false, 'Replace button must be sibling, not nested')
    assert.equal(hitTarget.contains(deleteBtn), false, 'Delete button must be sibling, not nested')
    assert.equal(replaceBtn.getAttribute('aria-label'), 'Replace Image')
    assert.equal(deleteBtn.getAttribute('aria-label'), 'Delete')
    assert.match(replaceBtn.className, /focus-visible:ring-2/)
    assert.match(deleteBtn.className, /focus-visible:ring-2/)

    await act(async () => {
      replaceBtn.click()
      deleteBtn.click()
    })
    assert.equal(replaceCalls, 1)
    assert.equal(deleteCalls, 1)

    await act(async () => {
      root.unmount()
    })
  })
}

function testPdfViewerPrintModalWiring() {
  const viewerSource = fs.readFileSync(
    path.join(repoRoot, 'src', 'lightweight-office', 'editors', 'PdfViewer.tsx'),
    'utf8',
  )
  const toolbarSource = fs.readFileSync(
    path.join(repoRoot, 'src', 'lightweight-office', 'components', 'PdfToolbar.tsx'),
    'utf8',
  )
  assert.match(viewerSource, /useModalDialog<HTMLDivElement>\(\{\s*open:\s*Boolean\(printProgress\),\s*onClose:\s*cancelPrint/, 'PdfViewer must connect pdf-print-progress to useModalDialog with open and onClose: cancelPrint')
  assert.match(viewerSource, /ref=\{printDialogRef\}[\s\S]*?role="dialog"[\s\S]*?aria-modal="true"[\s\S]*?aria-labelledby=\{printDialogTitleId\}/, 'pdf-print-progress must wire printDialogRef and aria-labelledby')
  assert.match(viewerSource, /role="progressbar"[\s\S]*?aria-valuemin=\{0\}[\s\S]*?aria-valuemax=\{100\}[\s\S]*?aria-valuenow=\{printPercent\}/, 'pdf-print-progress must expose progressbar semantics with live aria-valuenow')
  assert.match(viewerSource, /onCancelPageInput=\{restorePreviousFocus\}[\s\S]*?onCommitPageInput=\{restorePreviousFocus\}/, 'PdfViewer must wire restorePreviousFocus to both onCancelPageInput and onCommitPageInput')
  assert.match(toolbarSource, /if \(e\.key === 'Enter'\) \{\s*e\.preventDefault\(\)\s*commitPageInput\(true\)/, 'PdfToolbar Enter branch must call commitPageInput(true) to restore focus')
  assert.match(toolbarSource, /const commitPageInput = \(restoreFocus = false\) => \{[\s\S]*?if \(restoreFocus\) \{\s*onCommitPageInput\?\.\(\)\s*\}[\s\S]*?onGoToPage\([\s\S]*?if \(restoreFocus\) \{\s*onCommitPageInput\?\.\(\)\s*\}/, 'PdfToolbar commitPageInput must invoke onCommitPageInput only when restoreFocus is true on both invalid and valid paths')
}

async function main() {
  await testPdfPageOrganizerA11y()
  await testPdfPageImageLayerA11y()
  testPdfViewerPrintModalWiring()
  console.log('pdf a11y listbox, print modal, and sibling image actions: ok')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
