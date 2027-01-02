import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'

const requireFromHere = createRequire(import.meta.url)
requireFromHere.extensions['.svg'] = (mod, filename) => {
  mod.exports = filename
}

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function createDomEnv() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  dom.window.HTMLElement.prototype.scrollIntoView = () => {}
  dom.window.HTMLElement.prototype.attachEvent = () => {}
  dom.window.HTMLElement.prototype.detachEvent = () => {}
  class MockResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    ResizeObserver: MockResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const originals = new Map()
  for (const [key, value] of Object.entries(globals)) {
    originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true })
  }
  return {
    dom,
    cleanup() {
      for (const [key, desc] of originals) {
        if (desc) {
          Object.defineProperty(globalThis, key, desc)
        } else {
          Reflect.deleteProperty(globalThis, key)
        }
      }
      dom.window.close()
    },
  }
}

function dispatchPointer(dom, target, type, init = {}) {
  const event = new dom.window.MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: init.button ?? 0,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    ctrlKey: init.ctrlKey ?? false,
    shiftKey: init.shiftKey ?? false,
  })
  Object.defineProperty(event, 'pointerId', { value: init.pointerId ?? 1 })
  target.dispatchEvent(event)
  return event
}

function makeRect(left, top, width, height) {
  return {
    left,
    top,
    right: left + width,
    bottom: top + height,
    width,
    height,
    x: left,
    y: top,
    toJSON: () => ({}),
  }
}

async function testPointerDragCoordinatorUnit() {
  const env = createDomEnv()
  try {
    const {
      POINTER_DRAG_THRESHOLD_PX,
      startPointerDrag,
    } = await import('../src/lib/pointer-drag')
    const {
      MAX_AGENT_ATTACHMENTS,
      sanitizeAgentAttachmentPayload,
    } = await import('../src/lib/agent-attachments')

    // 1. Movement below threshold does not start drag and allows click passthrough
    let started = 0
    let dropped = 0
    let cancelled = 0
    startPointerDrag(
      { button: 0, pointerId: 1, clientX: 100, clientY: 100 },
      {
        preview: { label: 'test.docx' },
        onStart: () => { started += 1 },
        onDrop: () => { dropped += 1 },
        onCancel: () => { cancelled += 1 },
      },
    )
    dispatchPointer(env.dom, env.dom.window, 'pointermove', {
      clientX: 100 + POINTER_DRAG_THRESHOLD_PX - 2,
      clientY: 100,
    })
    dispatchPointer(env.dom, env.dom.window, 'pointerup', {
      clientX: 100 + POINTER_DRAG_THRESHOLD_PX - 2,
      clientY: 100,
    })
    assert.equal(started, 0, 'movement below threshold must not start drag')
    assert.equal(dropped, 0)
    assert.equal(cancelled, 0)
    assert.equal(env.dom.window.document.querySelector('[data-testid="pointer-drag-preview"]'), null)

    // 2. Movement >= threshold starts drag, shows ghost preview, commits on pointerup, suppresses trailing click
    let clicksReceived = 0
    const button = env.dom.window.document.createElement('button')
    button.addEventListener('click', () => { clicksReceived += 1 })
    env.dom.window.document.body.appendChild(button)

    startPointerDrag(
      { button: 0, pointerId: 2, clientX: 10, clientY: 10 },
      {
        preview: { label: 'report.docx', count: 3 },
        onStart: () => { started += 1 },
        onDrop: () => { dropped += 1 },
        onCancel: () => { cancelled += 1 },
      },
    )
    dispatchPointer(env.dom, env.dom.window, 'pointermove', { pointerId: 2, clientX: 40, clientY: 50 })
    assert.equal(started, 1)
    const preview = env.dom.window.document.querySelector('[data-testid="pointer-drag-preview"]')
    assert.ok(preview, 'ghost preview must be rendered while dragging')
    assert.ok(preview.textContent.includes('report.docx'))
    assert.ok(preview.textContent.includes('3'))

    dispatchPointer(env.dom, env.dom.window, 'pointerup', { pointerId: 2, clientX: 40, clientY: 50 })
    assert.equal(dropped, 1)
    assert.equal(env.dom.window.document.querySelector('[data-testid="pointer-drag-preview"]'), null)
    // Trailing synthetic click right after drag drop is suppressed
    button.dispatchEvent(new env.dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))
    assert.equal(clicksReceived, 0, 'trailing click after drag completion must be suppressed')

    // 3. Escape, blur, and pointercancel each cancel active drag cleanly
    for (const cancelMode of ['escape', 'blur', 'pointercancel']) {
      const beforeCancelled = cancelled
      const beforeDropped = dropped
      startPointerDrag(
        { button: 0, pointerId: 3, clientX: 10, clientY: 10 },
        {
          preview: { label: 'cancel.docx' },
          onDrop: () => { dropped += 1 },
          onCancel: () => { cancelled += 1 },
        },
      )
      dispatchPointer(env.dom, env.dom.window, 'pointermove', { pointerId: 3, clientX: 30, clientY: 30 })
      assert.ok(env.dom.window.document.querySelector('[data-testid="pointer-drag-preview"]'))
      if (cancelMode === 'escape') {
        env.dom.window.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      } else if (cancelMode === 'blur') {
        env.dom.window.dispatchEvent(new env.dom.window.Event('blur'))
      } else {
        dispatchPointer(env.dom, env.dom.window, 'pointercancel', { pointerId: 3, clientX: 30, clientY: 30 })
      }
      assert.equal(cancelled, beforeCancelled + 1, `${cancelMode} must invoke onCancel`)
      assert.equal(dropped, beforeDropped, `${cancelMode} must not invoke onDrop`)
      assert.equal(env.dom.window.document.querySelector('[data-testid="pointer-drag-preview"]'), null)
    }

    // 4. Non-primary button does not start drag
    const middleHandle = startPointerDrag(
      { button: 1, pointerId: 4, clientX: 10, clientY: 10 },
      { onStart: () => { started += 1 } },
    )
    assert.equal(middleHandle, null)

    // 5. sanitizeAgentAttachmentPayload enforces opaque grantId and MAX_AGENT_ATTACHMENTS
    const many = Array.from({ length: MAX_AGENT_ATTACHMENTS + 5 }, (_, idx) => ({
      path: `/tmp/doc-${idx}.docx`,
      grantId: `grant-${idx}`,
      name: `doc-${idx}.docx`,
      source: 'browse',
    }))
    const sanitized = sanitizeAgentAttachmentPayload([
      { path: '/tmp/no-grant.docx', grantId: '', name: 'no-grant.docx', source: 'browse' },
      ...many,
    ])
    assert.equal(sanitized.length, MAX_AGENT_ATTACHMENTS)
    assert.equal(sanitized[0].grantId, 'grant-0')
  } finally {
    env.cleanup()
  }
}

async function testDocumentTabBarAndChatDrop() {
  const env = createDomEnv()
  try {
    const { DocumentTabBar } = await import('../src/lightweight-office/components/DocumentTabBar')
    const { registerAgentAttachmentDropZone } = await import('../src/lib/pointer-drag')
    const { registerFileGrant } = await import('../src/platform/grants')

    registerFileGrant({ path: '/tmp/alpha.docx', grantId: 'grant-alpha' }, 'document')
    registerFileGrant({ path: '/tmp/beta.docx', grantId: 'grant-beta' }, 'document')
    registerFileGrant({ path: '/tmp/gamma.docx', grantId: 'grant-gamma' }, 'document')

    const container = env.dom.window.document.getElementById('root')
    const root = createRoot(container)
    const reordered = []
    const selected = []
    const closed = []
    const tabs = [
      { id: 't1', name: 'alpha.docx', path: '/tmp/alpha.docx', kind: 'word' },
      { id: 't2', name: 'beta.docx', path: '/tmp/beta.docx', kind: 'word' },
      { id: 't3', name: 'gamma.docx', path: '/tmp/gamma.docx', kind: 'word' },
    ]

    await act(async () => {
      root.render(
        React.createElement(DocumentTabBar, {
          tabs,
          activeTabId: 't1',
          onSelect: (id) => selected.push(id),
          onClose: (id) => closed.push(id),
          onReorder: (ids) => reordered.push(ids),
        }),
      )
    })

    const strip = container.querySelector('[data-testid="document-tab-bar-strip"]')
    strip.getBoundingClientRect = () => makeRect(0, 0, 400, 38)
    const tab1 = container.querySelector('[data-testid="document-tab-t1"]')
    const tab2 = container.querySelector('[data-testid="document-tab-t2"]')
    const tab3 = container.querySelector('[data-testid="document-tab-t3"]')
    assert.equal(tab1.getAttribute('draggable'), null, 'DocumentTabBar tab must not set HTML5 draggable')
    tab1.getBoundingClientRect = () => makeRect(0, 4, 120, 30)
    tab2.getBoundingClientRect = () => makeRect(124, 4, 120, 30)
    tab3.getBoundingClientRect = () => makeRect(248, 4, 120, 30)

    // 1. Reorder tab 1 onto tab 3
    await act(async () => {
      dispatchPointer(env.dom, tab1, 'pointerdown', { clientX: 40, clientY: 16 })
      dispatchPointer(env.dom, env.dom.window, 'pointermove', { clientX: 290, clientY: 16 })
      dispatchPointer(env.dom, env.dom.window, 'pointerup', { clientX: 290, clientY: 16 })
    })
    assert.deepEqual(reordered, [['t2', 't3', 't1']])

    // 2. Drag tab 1 onto registered AgentChat drop zone -> attaches instead of reordering
    const chatBox = env.dom.window.document.createElement('div')
    chatBox.getBoundingClientRect = () => makeRect(500, 200, 300, 120)
    env.dom.window.document.body.appendChild(chatBox)
    const hoverStates = []
    const droppedAttachments = []
    const unregisterChat = registerAgentAttachmentDropZone({
      getElement: () => chatBox,
      onHoverChange: (active) => hoverStates.push(active),
      onDrop: (items) => droppedAttachments.push(items),
    })

    reordered.length = 0
    await act(async () => {
      dispatchPointer(env.dom, tab1, 'pointerdown', { clientX: 40, clientY: 16 })
      dispatchPointer(env.dom, env.dom.window, 'pointermove', { clientX: 620, clientY: 250 })
    })
    assert.equal(hoverStates[hoverStates.length - 1], true)
    await act(async () => {
      dispatchPointer(env.dom, env.dom.window, 'pointerup', { clientX: 620, clientY: 250 })
    })
    assert.deepEqual(reordered, [], 'dropping tab onto AgentChat must not reorder tabs')
    assert.equal(droppedAttachments.length, 1)
    assert.equal(droppedAttachments[0][0].path, '/tmp/alpha.docx')
    assert.equal(droppedAttachments[0][0].grantId, 'grant-alpha')
    assert.equal(droppedAttachments[0][0].source, 'tab')
    assert.equal(hoverStates[hoverStates.length - 1], false)

    // 3. Short click selects tab and middle-click closes tab
    await act(async () => {
      dispatchPointer(env.dom, tab2, 'pointerdown', { clientX: 160, clientY: 16 })
      dispatchPointer(env.dom, env.dom.window, 'pointerup', { clientX: 162, clientY: 16 })
      tab2.dispatchEvent(new env.dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    assert.deepEqual(selected, ['t2'])

    await act(async () => {
      tab3.dispatchEvent(new env.dom.window.MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }))
    })
    assert.deepEqual(closed, ['t3'])

    unregisterChat()
    await act(async () => {
      root.unmount()
    })
  } finally {
    env.cleanup()
  }
}

async function testFileManagerSourcesToAgentChat() {
  const env = createDomEnv()
  try {
    const { FileTree } = await import('../src/components/file-manager/FileTree')
    const { RecentFiles } = await import('../src/components/file-manager/RecentFiles')
    const { FileSearch } = await import('../src/components/file-manager/FileSearch')
    const { registerAgentAttachmentDropZone } = await import('../src/lib/pointer-drag')
    const { registerFileGrant } = await import('../src/platform/grants')
    const { useFileStore } = await import('../src/stores/file.store')

    registerFileGrant({ path: '/tmp/tree-doc.docx', grantId: 'grant-tree-1' }, 'browse')
    registerFileGrant({ path: '/tmp/recent-1.docx', grantId: 'grant-recent-1' }, 'browse')
    registerFileGrant({ path: '/tmp/recent-2.xlsx', grantId: 'grant-recent-2' }, 'browse')
    registerFileGrant({ path: '/tmp/search-1.pdf', grantId: 'grant-search-1' }, 'browse')

    const chatBox = env.dom.window.document.createElement('div')
    chatBox.getBoundingClientRect = () => makeRect(500, 200, 300, 120)
    env.dom.window.document.body.appendChild(chatBox)

    const droppedBatches = []
    const unregisterChat = registerAgentAttachmentDropZone({
      getElement: () => chatBox,
      onHoverChange: () => {},
      onDrop: (items) => droppedBatches.push(items),
    })

    const container = env.dom.window.document.getElementById('root')
    const root = createRoot(container)
    const opened = []

    // 1. FileTree pointer drag
    await act(async () => {
      root.render(
        React.createElement(FileTree, {
          entries: [
            { name: 'tree-doc.docx', path: '/tmp/tree-doc.docx', isDirectory: false, extension: '.docx' },
          ],
          directoryKey: '/tmp',
          onOpenFile: (p) => opened.push(p),
          onOpenDir: () => {},
        }),
      )
    })
    const treeRow = container.querySelector('[data-agent-attachment-path="/tmp/tree-doc.docx"]')
    assert.ok(treeRow)
    assert.equal(treeRow.getAttribute('draggable'), null)
    await act(async () => {
      dispatchPointer(env.dom, treeRow, 'pointerdown', { clientX: 20, clientY: 20 })
      dispatchPointer(env.dom, env.dom.window, 'pointermove', { clientX: 600, clientY: 240 })
      dispatchPointer(env.dom, env.dom.window, 'pointerup', { clientX: 600, clientY: 240 })
    })
    assert.equal(droppedBatches.length, 1)
    assert.equal(droppedBatches[0][0].path, '/tmp/tree-doc.docx')
    assert.equal(droppedBatches[0][0].grantId, 'grant-tree-1')
    assert.equal(droppedBatches[0][0].source, 'browse')

    // 2. RecentFiles multi-select batch pointer drag
    await act(async () => {
      root.render(
        React.createElement(RecentFiles, {
          files: [
            { name: 'recent-1.docx', path: '/tmp/recent-1.docx', openedAt: Date.now() },
            { name: 'recent-2.xlsx', path: '/tmp/recent-2.xlsx', openedAt: Date.now() - 1000 },
          ],
          onOpen: (p) => opened.push(p),
        }),
      )
    })
    const checkboxes = container.querySelectorAll('[data-recent-file-select]')
    assert.equal(checkboxes.length, 2)
    await act(async () => {
      checkboxes[0].dispatchEvent(new env.dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))
      checkboxes[1].dispatchEvent(new env.dom.window.MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    const recentRow1 = container.querySelector('[data-agent-attachment-path="/tmp/recent-1.docx"]')
    assert.equal(recentRow1.getAttribute('draggable'), null)
    await act(async () => {
      dispatchPointer(env.dom, recentRow1, 'pointerdown', { clientX: 30, clientY: 30 })
      dispatchPointer(env.dom, env.dom.window, 'pointermove', { clientX: 600, clientY: 240 })
      const preview = env.dom.window.document.querySelector('[data-testid="pointer-drag-preview"]')
      assert.ok(preview && preview.textContent.includes('2'), 'multi-select preview must display count 2')
      dispatchPointer(env.dom, env.dom.window, 'pointerup', { clientX: 600, clientY: 240 })
    })
    assert.equal(droppedBatches.length, 2)
    assert.deepEqual(
      droppedBatches[1].map((item) => [item.path, item.grantId, item.source]),
      [
        ['/tmp/recent-1.docx', 'grant-recent-1', 'recent'],
        ['/tmp/recent-2.xlsx', 'grant-recent-2', 'recent'],
      ],
    )

    // 3. FileSearch result pointer drag
    useFileStore.setState({
      searchQuery: 'search-1',
      searchResults: [
        { name: 'search-1.pdf', path: '/tmp/search-1.pdf', isDirectory: false, extension: '.pdf' },
      ],
      isSearching: false,
      currentDir: '/tmp',
    })
    await act(async () => {
      root.render(
        React.createElement(FileSearch, {
          onOpen: (p) => opened.push(p),
        }),
      )
    })
    const searchRow = container.querySelector('[data-agent-attachment-path="/tmp/search-1.pdf"]')
    assert.ok(searchRow)
    assert.equal(searchRow.getAttribute('draggable'), null)
    await act(async () => {
      dispatchPointer(env.dom, searchRow, 'pointerdown', { clientX: 25, clientY: 25 })
      dispatchPointer(env.dom, env.dom.window, 'pointermove', { clientX: 600, clientY: 240 })
      dispatchPointer(env.dom, env.dom.window, 'pointerup', { clientX: 600, clientY: 240 })
    })
    assert.equal(droppedBatches.length, 3)
    assert.equal(droppedBatches[2][0].path, '/tmp/search-1.pdf')
    assert.equal(droppedBatches[2][0].grantId, 'grant-search-1')

    unregisterChat()
    await act(async () => {
      root.unmount()
    })
    useFileStore.setState({ searchQuery: '', searchResults: [], isSearching: false })
  } finally {
    env.cleanup()
  }
}

async function testPdfPageOrganizerPointerReorder() {
  const env = createDomEnv()
  try {
    const { PdfPageOrganizer } = await import('../src/lightweight-office/editors/PdfPageOrganizer')
    const container = env.dom.window.document.getElementById('root')
    const root = createRoot(container)
    const reorders = []
    const selections = []
    const pages = [
      { index: 0, width: 595, height: 842, rotation: 0 },
      { index: 1, width: 595, height: 842, rotation: 0 },
      { index: 2, width: 595, height: 842, rotation: 0 },
      { index: 3, width: 595, height: 842, rotation: 0 },
    ]

    const renderOrganizer = async (canAssemble = true, busy = false) => {
      await act(async () => {
        root.render(
          React.createElement(PdfPageOrganizer, {
            pages,
            currentPage: 1,
            selectedPages: [0],
            canAssemble,
            busy,
            clientRef: { current: null },
            thumbnailVersion: 0,
            rotation: 0,
            onSelectPages: (next) => selections.push(next),
            onGoToPage: () => {},
            onInsertBlankPage: () => {},
            onMergePdf: () => {},
            onRotatePages: () => {},
            onDeletePages: () => {},
            onReorderPages: (order) => reorders.push(order),
            onExportPages: () => {},
          }),
        )
      })
    }

    await renderOrganizer(true, false)
    const listbox = container.querySelector('[role="listbox"]')
    listbox.getBoundingClientRect = () => makeRect(0, 0, 220, 440)
    for (let i = 0; i < 4; i += 1) {
      const card = container.querySelector(`[data-testid="pdf-organizer-page-${i + 1}"]`)
      assert.equal(card.getAttribute('draggable'), null, 'PdfPageOrganizer card must not set HTML5 draggable')
      card.getBoundingClientRect = () => makeRect(8, i * 100, 190, 96)
    }

    const card1 = container.querySelector('[data-testid="pdf-organizer-page-1"]')
    const card3 = container.querySelector('[data-testid="pdf-organizer-page-3"]')

    // 1. Pointer drag page 1 onto page 3 -> [1, 2, 0, 3]
    await act(async () => {
      dispatchPointer(env.dom, card1, 'pointerdown', { clientX: 50, clientY: 40 })
      dispatchPointer(env.dom, env.dom.window, 'pointermove', { clientX: 50, clientY: 240 })
    })
    assert.equal(card1.getAttribute('data-dragging'), 'true')
    assert.equal(card3.getAttribute('data-drop-target'), 'true')
    await act(async () => {
      dispatchPointer(env.dom, env.dom.window, 'pointerup', { clientX: 50, clientY: 240 })
    })
    assert.deepEqual(reorders, [[1, 2, 0, 3]])
    assert.equal(card1.getAttribute('data-dragging'), null)
    assert.equal(card3.getAttribute('data-drop-target'), null)

    // 2. Escape cancels drag without reordering
    reorders.length = 0
    await act(async () => {
      dispatchPointer(env.dom, card1, 'pointerdown', { clientX: 50, clientY: 40 })
      dispatchPointer(env.dom, env.dom.window, 'pointermove', { clientX: 50, clientY: 240 })
      env.dom.window.dispatchEvent(new env.dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      dispatchPointer(env.dom, env.dom.window, 'pointerup', { clientX: 50, clientY: 240 })
    })
    assert.deepEqual(reorders, [])

    // 3. Disabled when canAssemble=false or busy=true
    await renderOrganizer(false, false)
    const disabledCard1 = container.querySelector('[data-testid="pdf-organizer-page-1"]')
    await act(async () => {
      dispatchPointer(env.dom, disabledCard1, 'pointerdown', { clientX: 50, clientY: 40 })
      dispatchPointer(env.dom, env.dom.window, 'pointermove', { clientX: 50, clientY: 240 })
      dispatchPointer(env.dom, env.dom.window, 'pointerup', { clientX: 50, clientY: 240 })
    })
    assert.deepEqual(reorders, [])

    await act(async () => {
      root.unmount()
    })
  } finally {
    env.cleanup()
  }
}

function testNoHtml5DragContractsRemain() {
  const migratedFiles = [
    'src/lightweight-office/components/DocumentTabBar.tsx',
    'src/components/agent/AgentChat.tsx',
    'src/components/file-manager/FileTree.tsx',
    'src/components/file-manager/RecentFiles.tsx',
    'src/components/file-manager/FileSearch.tsx',
    'src/lightweight-office/editors/PresentationSlideNavigator.tsx',
    'src/lightweight-office/editors/presentation-controls.tsx',
    'src/lightweight-office/editors/PdfPageOrganizer.tsx',
  ]
  for (const relPath of migratedFiles) {
    const content = fs.readFileSync(path.join(rootDir, relPath), 'utf8')
    assert.doesNotMatch(content, /\bonDragStart\b/, `${relPath} must not use onDragStart`)
    assert.doesNotMatch(content, /\bonDragOver\b/, `${relPath} must not use onDragOver`)
    assert.doesNotMatch(content, /\bonDrop=/, `${relPath} must not use HTML5 onDrop`)
    assert.doesNotMatch(content, /\bdraggable\s*=\s*\{(?!false\b)/, `${relPath} must only keep draggable={false}`)
    assert.doesNotMatch(content, /\bdraggable\s*$/m, `${relPath} must not use bare draggable attribute`)
  }
}

async function main() {
  await testPointerDragCoordinatorUnit()
  await testDocumentTabBarAndChatDrop()
  await testFileManagerSourcesToAgentChat()
  await testPdfPageOrganizerPointerReorder()
  testNoHtml5DragContractsRemain()
  console.log('Pointer Events drag migration tests passed')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
