import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { act, createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { PdfOutlinePanel } from '../src/lightweight-office/editors/PdfOutlinePanel.tsx'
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
  assert.match(viewerSource, /useModalDialog<HTMLDivElement>\(\{\s*open:\s*Boolean\(printProgress\),\s*onClose:\s*cancelPrint/, 'PdfViewer must connect pdf-print-progress to useModalDialog with open and onClose: cancelPrint')
  assert.match(viewerSource, /ref=\{printDialogRef\}[\s\S]*?role="dialog"[\s\S]*?aria-modal="true"[\s\S]*?aria-labelledby=\{printDialogTitleId\}/, 'pdf-print-progress must wire printDialogRef and aria-labelledby')
  assert.match(viewerSource, /role="progressbar"[\s\S]*?aria-valuemin=\{0\}[\s\S]*?aria-valuemax=\{100\}[\s\S]*?aria-valuenow=\{printPercent\}/, 'pdf-print-progress must expose progressbar semantics with live aria-valuenow')
}

async function testPdfOutlinePanelA11y() {
  await withDom(async (dom) => {
    const container = dom.window.document.getElementById('root')
    const root = createRoot(container)
    const navigatedPages = []
    const outlineItems = [
      {
        title: 'Chapter 1',
        pageIndex: 0,
        open: false,
        children: [
          { title: 'Section 1.1', pageIndex: 1, children: [] },
          { title: 'Section 1.2', pageIndex: 2, children: [] },
        ],
      },
      {
        title: 'Chapter 2',
        pageIndex: 3,
        children: [],
      },
      {
        title: 'Appendix Group',
        pageIndex: null,
        open: false,
        children: [
          { title: 'Appendix A', pageIndex: 4, children: [] },
        ],
      },
    ]

    function Harness() {
      const [currentPage, setCurrentPage] = useState(1)
      return createElement(PdfOutlinePanel, {
        items: outlineItems,
        loading: false,
        currentPage,
        onGoToPage: (pageNumber) => {
          navigatedPages.push(pageNumber)
          setCurrentPage(pageNumber)
        },
      })
    }

    await act(async () => {
      root.render(createElement(Harness))
    })

    // 1. Direct <ul role="tree"> ownership without intermediate implicit list or outer <div role="tree">
    const tree = container.querySelector('[role="tree"]')
    assert.ok(tree, 'PdfOutlinePanel must render a role="tree" container')
    assert.equal(tree.tagName, 'UL', 'role="tree" must be on the top-level <ul> itself')
    assert.ok((tree.getAttribute('aria-label') ?? '').trim().length > 0, 'role="tree" must have aria-label')
    const directTreeItems = Array.from(tree.children)
    assert.equal(directTreeItems.length, 3, 'Top-level <ul> must directly own 3 treeitem children')
    for (const child of directTreeItems) {
      assert.equal(child.tagName, 'LI')
      assert.equal(child.getAttribute('role'), 'treeitem')
    }

    // 2. Zero nested <button> elements inside the tree
    assert.equal(tree.querySelectorAll('button').length, 0, 'PdfOutlinePanel must not nest <button> inside treeitem')

    // 3. Verify ARIA metadata, roving tabIndex, and focus-visible ring
    assert.equal(directTreeItems[0].getAttribute('tabindex'), '0')
    assert.equal(directTreeItems[1].getAttribute('tabindex'), '-1')
    assert.equal(directTreeItems[2].getAttribute('tabindex'), '-1')
    assert.equal(directTreeItems[0].getAttribute('aria-level'), '1')
    assert.equal(directTreeItems[0].getAttribute('aria-setsize'), '3')
    assert.equal(directTreeItems[0].getAttribute('aria-posinset'), '1')
    assert.equal(directTreeItems[0].getAttribute('aria-expanded'), 'false')
    assert.equal(directTreeItems[0].getAttribute('aria-selected'), 'true')
    assert.equal(directTreeItems[1].getAttribute('aria-expanded'), null)
    assert.equal(directTreeItems[1].getAttribute('aria-selected'), 'false')
    assert.match(directTreeItems[0].className, /focus-visible:ring-2/)
    assert.doesNotMatch(
      container.querySelector('[data-testid="pdf-outline-item-0"]').className,
      /(^|\s)outline-none(\s|$)/,
      'Outline item row must not hide focus with bare outline-none',
    )

    // 4. ArrowRight expands collapsed parent; second ArrowRight moves focus to first child
    await act(async () => {
      directTreeItems[0].focus()
      directTreeItems[0].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    assert.equal(directTreeItems[0].getAttribute('aria-expanded'), 'true')
    const subGroup = directTreeItems[0].querySelector('ul[role="group"]')
    assert.ok(subGroup, 'Expanded node must render child <ul role="group">')
    const childItems = Array.from(subGroup.children)
    assert.equal(childItems.length, 2)
    assert.equal(childItems[0].getAttribute('aria-level'), '2')
    assert.equal(childItems[0].getAttribute('aria-setsize'), '2')
    assert.equal(childItems[0].getAttribute('aria-posinset'), '1')

    await act(async () => {
      directTreeItems[0].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    assert.equal(dom.window.document.activeElement, childItems[0])
    assert.equal(childItems[0].getAttribute('tabindex'), '0')
    assert.equal(directTreeItems[0].getAttribute('tabindex'), '-1')

    // 5. ArrowDown moves to Section 1.2, Enter navigates to page 3
    await act(async () => {
      childItems[0].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    assert.equal(dom.window.document.activeElement, childItems[1])
    await act(async () => {
      childItems[1].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.equal(navigatedPages[navigatedPages.length - 1], 3)
    assert.equal(childItems[1].getAttribute('aria-selected'), 'true')

    // 6. Collapsing an ancestor while a child is focused falls back roving tabIndex to the ancestor
    const toggleChapter1 = container.querySelector('[data-testid="pdf-outline-toggle-0"]')
    assert.ok(toggleChapter1)
    await act(async () => {
      toggleChapter1.click()
    })
    assert.equal(directTreeItems[0].getAttribute('aria-expanded'), 'false')
    assert.equal(directTreeItems[0].getAttribute('tabindex'), '0')
    assert.equal(tree.querySelectorAll('[role="treeitem"][tabindex="0"]').length, 1)

    // 7. Re-expand, move to child, ArrowLeft returns to parent, second ArrowLeft collapses parent
    await act(async () => {
      directTreeItems[0].focus()
      directTreeItems[0].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    await act(async () => {
      directTreeItems[0].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    const section11 = directTreeItems[0].querySelector('ul[role="group"] > li[role="treeitem"]')
    assert.equal(dom.window.document.activeElement, section11)
    await act(async () => {
      section11.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
    })
    assert.equal(dom.window.document.activeElement, directTreeItems[0])
    await act(async () => {
      directTreeItems[0].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
    })
    assert.equal(directTreeItems[0].getAttribute('aria-expanded'), 'false')

    // 8. End moves to last visible node (Appendix Group), Space toggles destination-less group, Home returns to first node
    await act(async () => {
      directTreeItems[0].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
    })
    assert.equal(dom.window.document.activeElement, directTreeItems[2])
    await act(async () => {
      directTreeItems[2].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }))
    })
    assert.equal(directTreeItems[2].getAttribute('aria-expanded'), 'true')
    await act(async () => {
      directTreeItems[2].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
    })
    assert.equal(dom.window.document.activeElement, directTreeItems[1])
    await act(async () => {
      directTreeItems[1].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
    })
    assert.equal(dom.window.document.activeElement, directTreeItems[0])

    await act(async () => {
      root.unmount()
    })
  })
}

function testPdfSidebarTablistA11y() {
  const viewerSource = fs.readFileSync(
    path.join(repoRoot, 'src', 'lightweight-office', 'editors', 'PdfViewer.tsx'),
    'utf8',
  )
  assert.match(viewerSource, /const sidebarTabsId = useId\(\)/, 'PdfViewer must use useId() for sidebar tab/panel IDs')
  assert.match(
    viewerSource,
    /handleSidebarTabKeyDown[\s\S]*?ArrowLeft[\s\S]*?Home[\s\S]*?thumbnails[\s\S]*?ArrowRight[\s\S]*?End[\s\S]*?outline/,
    'PdfViewer sidebar tablist must handle ArrowLeft/Home and ArrowRight/End keyboard switching',
  )
  assert.match(
    viewerSource,
    /id=\{thumbnailsTabId\}[\s\S]*?role="tab"[\s\S]*?aria-selected=\{sidebarTab === 'thumbnails'\}[\s\S]*?aria-controls=\{thumbnailsPanelId\}[\s\S]*?tabIndex=\{sidebarTab === 'thumbnails' \? 0 : -1\}[\s\S]*?data-testid="pdf-sidebar-tab-thumbnails"[\s\S]*?focus-visible:ring-2[\s\S]*?onKeyDown=\{handleSidebarTabKeyDown\}/,
    'Thumbnails tab must wire id, aria-controls, roving tabIndex, focus-visible ring, and onKeyDown',
  )
  assert.match(
    viewerSource,
    /id=\{outlineTabId\}[\s\S]*?role="tab"[\s\S]*?aria-selected=\{sidebarTab === 'outline'\}[\s\S]*?aria-controls=\{outlinePanelId\}[\s\S]*?tabIndex=\{sidebarTab === 'outline' \? 0 : -1\}[\s\S]*?data-testid="pdf-sidebar-tab-outline"[\s\S]*?focus-visible:ring-2[\s\S]*?onKeyDown=\{handleSidebarTabKeyDown\}/,
    'Outline tab must wire id, aria-controls, roving tabIndex, focus-visible ring, and onKeyDown',
  )
  assert.match(
    viewerSource,
    /id=\{thumbnailsPanelId\}[\s\S]*?role="tabpanel"[\s\S]*?aria-labelledby=\{thumbnailsTabId\}/,
    'Thumbnails panel must wrap PdfPageOrganizer in role="tabpanel" with aria-labelledby',
  )
  assert.match(
    viewerSource,
    /id=\{outlinePanelId\}[\s\S]*?role="tabpanel"[\s\S]*?aria-labelledby=\{outlineTabId\}/,
    'Outline panel must wrap PdfOutlinePanel in role="tabpanel" with aria-labelledby',
  )
}

async function main() {
  await testPdfPageOrganizerA11y()
  await testPdfPageImageLayerA11y()
  await testPdfOutlinePanelA11y()
  testPdfSidebarTablistA11y()
  testPdfViewerPrintModalWiring()
  console.log('pdf a11y listbox, outline tree, sidebar tablist, print modal, and sibling image actions: ok')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
