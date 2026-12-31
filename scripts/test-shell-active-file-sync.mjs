import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { JSDOM } from 'jsdom'

const STUB_EDITORS = new Map([
  ['src/lightweight-office/editors/TextEditor.tsx', 'TextEditor'],
  ['src/lightweight-office/editors/CodeEditor.tsx', 'CodeEditor'],
  ['src/lightweight-office/editors/PdfViewer.tsx', 'PdfViewer'],
  ['src/lightweight-office/editors/WordEditor.tsx', 'WordEditor'],
  ['src/lightweight-office/editors/ExcelEditor.tsx', 'ExcelEditor'],
  ['src/lightweight-office/editors/PresentationViewer.tsx', 'PresentationViewer'],
])

const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) {
      return { format: 'module', shortCircuit: true, source: 'export default {}' }
    }
    for (const [suffix, exportName] of STUB_EDITORS) {
      if (url.endsWith(suffix)) {
        const source = `
          import { createElement } from 'react'
          export function ${exportName}(props) {
            return createElement('div', { 'data-spy-editor': ${JSON.stringify(exportName)}, 'data-file-path': props.filePath })
          }
        `
        return { format: 'module', shortCircuit: true, source }
      }
    }
    return nextLoad(url, context)
  },
})

function setupDom(invokeImpl) {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
  dom.window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
    unregisterListener: () => {},
  }
  dom.window.__TAURI_INTERNALS__ = {
    invoke: invokeImpl,
    transformCallback: () => 1,
    unregisterCallback: () => {},
    metadata: {
      currentWindow: { label: 'main' },
      currentWebview: { windowLabel: 'main', label: 'main' },
    },
  }
  const globals = {
    window: dom.window,
    document: dom.window.document,
    Element: dom.window.Element,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const previous = new Map()
  for (const [key, value] of Object.entries(globals)) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  return {
    dom,
    cleanup() {
      for (const [key, desc] of previous) {
        if (desc) Object.defineProperty(globalThis, key, desc)
        else delete globalThis[key]
      }
      dom.window.close()
    },
  }
}

async function flushRender(act, ticks = 4) {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

function getTabButtons(doc) {
  return [...doc.querySelectorAll('[data-testid="shell-document-tab-bar"] [role="tab"]')]
}

function getTabCloseButton(tabEl) {
  return tabEl.querySelector('button[aria-label]') ?? tabEl.querySelector('button')
}

async function run() {
  const ipcEvents = []
  let deferNextOpenFiles = false
  let releaseOpenFiles = null
  let failNextSetCurrentFile = false

  const invokeImpl = async (command, args) => {
    if (command === 'documents_set_open_files') {
      ipcEvents.push({ type: 'start', command, args })
      if (deferNextOpenFiles && args.files.length === 2) {
        deferNextOpenFiles = false
        await new Promise((resolve) => {
          releaseOpenFiles = resolve
        })
      }
      ipcEvents.push({ type: 'done', command, args })
      return { success: true }
    }
    if (command === 'documents_set_current_file') {
      ipcEvents.push({ type: 'start', command, args })
      if (failNextSetCurrentFile) {
        failNextSetCurrentFile = false
        ipcEvents.push({ type: 'error', command, args })
        throw new Error('simulated setCurrentFile IPC failure')
      }
      ipcEvents.push({ type: 'done', command, args })
      return { success: true }
    }
    return { success: true }
  }

  const env = setupDom(invokeImpl)
  let root = null
  const originalConsoleError = console.error
  const suppressedErrors = []
  console.error = (...args) => {
    const first = typeof args[0] === 'string' ? args[0] : ''
    if (first.includes('[document] Failed to sync active file')) {
      suppressedErrors.push(first)
      return
    }
    originalConsoleError(...args)
  }

  try {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { registerFileGrant } = await import('../src/platform/grants.ts')
    const { useEditorStore } = await import('../src/stores/editor.store.ts')
    const { useFileSessionStore } = await import('../src/stores/file-session.store.ts')
    const { TooltipProvider } = await import('../src/components/ui/tooltip.tsx')
    const { LightweightDocumentEditor } = await import('../src/lightweight-office/LightweightDocumentEditor.tsx')

    const slidesPath = '/ws/slides.pptx'
    const reportPath = '/ws/report.docx'
    const notesPath = '/ws/notes.md'

    registerFileGrant({ path: slidesPath, grantId: 'grant-slides' }, 'document')
    registerFileGrant({ path: reportPath, grantId: 'grant-report' }, 'document')
    registerFileGrant({ path: notesPath, grantId: 'grant-notes' }, 'document')

    // --- Case 1: Restore multi-tab session (>= 2 tabs) with deferred setOpenFiles ---
    useFileSessionStore.setState({
      hydrated: true,
      openFiles: [slidesPath, reportPath],
      activeFile: reportPath,
    })
    useEditorStore.getState().setCurrentFile(null)
    useEditorStore.getState().setIsDirty(false)
    useEditorStore.getState().setEditorReady(false)

    deferNextOpenFiles = true
    const host = document.getElementById('root')
    root = createRoot(host)

    await act(async () => {
      root.render(createElement(TooltipProvider, null, createElement(LightweightDocumentEditor)))
    })
    await flushRender(act)

    // While setOpenFiles([slides, report]) is still in flight, setCurrentFile(report) must wait.
    const startedOpenRestore = ipcEvents.filter((event) => (
      event.type === 'start'
      && event.command === 'documents_set_open_files'
      && event.args.files.length === 2
    ))
    assert.equal(startedOpenRestore.length, 1, 'restored session must start setOpenFiles([slides, report])')
    const prematureCurrent = ipcEvents.filter((event) => (
      event.type === 'start'
      && event.command === 'documents_set_current_file'
      && event.args.path === reportPath
    ))
    assert.equal(prematureCurrent.length, 0, 'setCurrentFile(report) must wait until setOpenFiles resolves')
    assert.ok(releaseOpenFiles, 'deferred setOpenFiles resolver should be captured')

    await act(async () => {
      releaseOpenFiles()
      releaseOpenFiles = null
    })
    await flushRender(act)

    const restoreOpenDoneIdx = ipcEvents.findIndex((event) => (
      event.type === 'done'
      && event.command === 'documents_set_open_files'
      && event.args.files.length === 2
    ))
    const restoreCurrentStartIdx = ipcEvents.findIndex((event) => (
      event.type === 'start'
      && event.command === 'documents_set_current_file'
      && event.args.path === reportPath
    ))
    assert.ok(restoreOpenDoneIdx >= 0, 'setOpenFiles([slides, report]) must finish')
    assert.ok(restoreCurrentStartIdx > restoreOpenDoneIdx, 'setCurrentFile(report) must run after setOpenFiles finishes')
    assert.ok(
      ipcEvents[restoreCurrentStartIdx].args.seq > ipcEvents[restoreOpenDoneIdx].args.seq,
      'setCurrentFile must carry a strictly larger seq than setOpenFiles',
    )

    // --- Case 2: Switch tabs between slides.pptx and report.docx ---
    ipcEvents.length = 0
    const tabsAfterRestore = getTabButtons(document)
    assert.equal(tabsAfterRestore.length, 2)

    await act(async () => {
      tabsAfterRestore[0].click()
    })
    await flushRender(act)

    const openCallsOnSwitch = ipcEvents.filter((event) => event.command === 'documents_set_open_files')
    const currentCallsOnSwitch = ipcEvents.filter((event) => (
      event.type === 'start' && event.command === 'documents_set_current_file'
    ))
    assert.equal(openCallsOnSwitch.length, 0, 'pure tab switch must not re-send setOpenFiles')
    assert.equal(currentCallsOnSwitch.length, 1, 'switching to slides.pptx must call setCurrentFile once')
    assert.equal(currentCallsOnSwitch[0].args.path, slidesPath)
    assert.equal(currentCallsOnSwitch[0].args.grantId, 'grant-slides')

    // Clicking the already active tab again must not trigger duplicate IPC.
    ipcEvents.length = 0
    await act(async () => {
      getTabButtons(document)[0].click()
    })
    await flushRender(act)
    assert.equal(ipcEvents.length, 0, 're-selecting active tab must not emit duplicate IPC')

    // --- Case 3: Close first active tab in [slides, report, notes] -> auto-activate report ---
    await act(async () => {
      useEditorStore.getState().setCurrentFile(notesPath)
    })
    await flushRender(act)

    // Switch back to first tab (slides.pptx) before closing it.
    await act(async () => {
      getTabButtons(document)[0].click()
    })
    await flushRender(act)

    ipcEvents.length = 0
    const firstTabCloseBtn = getTabCloseButton(getTabButtons(document)[0])
    assert.ok(firstTabCloseBtn, 'first tab must have a close button')
    await act(async () => {
      firstTabCloseBtn.click()
    })
    await flushRender(act)

    const closeOpenDoneIdx = ipcEvents.findIndex((event) => (
      event.type === 'done'
      && event.command === 'documents_set_open_files'
      && event.args.files.length === 2
    ))
    const closeCurrentStartIdx = ipcEvents.findIndex((event) => (
      event.type === 'start'
      && event.command === 'documents_set_current_file'
      && event.args.path === reportPath
    ))
    assert.ok(closeOpenDoneIdx >= 0, 'closing first tab must sync remaining [report, notes]')
    assert.ok(closeCurrentStartIdx > closeOpenDoneIdx, 'setCurrentFile(report) must run after setOpenFiles([report, notes])')
    assert.ok(
      ipcEvents[closeCurrentStartIdx].args.seq > ipcEvents[closeOpenDoneIdx].args.seq,
      'setCurrentFile after closing first tab must carry a strictly larger seq',
    )

    // --- Case 4: Switch to untitled / ungranted draft -> setCurrentFile(null) ---
    ipcEvents.length = 0
    await act(async () => {
      useEditorStore.getState().setCurrentFile(null)
    })
    await flushRender(act)

    const untitledCalls = ipcEvents.filter((event) => (
      event.type === 'start' && event.command === 'documents_set_current_file'
    ))
    assert.equal(untitledCalls.length, 1, 'switching to untitled/empty state must call setCurrentFile(null)')
    assert.equal(untitledCalls[0].args.path, null)

    // --- Case 5: Failure resets cached active signature so subsequent retry succeeds ---
    ipcEvents.length = 0
    failNextSetCurrentFile = true
    await act(async () => {
      useEditorStore.getState().setCurrentFile(notesPath)
    })
    await flushRender(act)

    assert.equal(suppressedErrors.length, 1, 'failed setCurrentFile must log error')
    const failedCalls = ipcEvents.filter((event) => (
      event.type === 'error'
      && event.command === 'documents_set_current_file'
      && event.args.path === notesPath
    ))
    assert.equal(failedCalls.length, 1, 'first setCurrentFile(notes) attempt should fail')

    // Closing background tab reportPath changes openFilesSignature while active tab stays notesPath.
    // Because the failed active signature was reset to null, setCurrentFile(notes) must be retried.
    ipcEvents.length = 0
    const reportTabCloseBtn = getTabCloseButton(getTabButtons(document)[0])
    assert.ok(reportTabCloseBtn, 'background report tab must have a close button')
    await act(async () => {
      reportTabCloseBtn.click()
    })
    await flushRender(act)

    const retryCalls = ipcEvents.filter((event) => (
      event.type === 'done'
      && event.command === 'documents_set_current_file'
      && event.args.path === notesPath
    ))
    assert.equal(retryCalls.length, 1, 'failed setCurrentFile must retry once signature cache was reset')

    console.log('PASS  LightweightDocumentEditor syncs active tab via desktopApi.documents.setCurrentFile')
  } finally {
    console.error = originalConsoleError
    if (root) {
      const { act } = await import('react')
      await act(async () => {
        root.unmount()
      })
    }
    env.cleanup()
    hooks.deregister()
  }
}

await run()
