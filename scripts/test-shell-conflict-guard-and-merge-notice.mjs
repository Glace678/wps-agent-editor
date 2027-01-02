import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { JSDOM } from 'jsdom'

const spyRegistry = {
  byKind: {
    text: [],
  },
}
globalThis.__shellConflictGuardSpy = spyRegistry

const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.css')) {
      return { format: 'module', shortCircuit: true, source: 'export default {}' }
    }
    if (url.endsWith('src/lightweight-office/editors/TextEditor.tsx')) {
      const source = `
        import { createElement } from 'react'
        export function TextEditor(props) {
          globalThis.__shellConflictGuardSpy.byKind.text.push(props)
          return createElement('div', { 'data-spy-editor': 'text', 'data-file-path': props.filePath })
        }
      `
      return { format: 'module', shortCircuit: true, source }
    }
    return nextLoad(url, context)
  },
})

function setupDom() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
  })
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

async function flushRender(act) {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

function getDialogs(doc) {
  return [...doc.querySelectorAll('[role="dialog"]')]
}

function getCancelButton(dialogEl) {
  return dialogEl.querySelector('header button')
}

function getTabButtons(doc) {
  return [...doc.querySelectorAll('[data-testid="shell-document-tab-bar"] [role="tab"]')]
}

async function run() {
  const env = setupDom()
  let root = null
  const externalChangeListeners = new Set()

  const { configureTauriBindings } = await import('../src/platform/index.ts')
  configureTauriBindings({
    invoke: async (command) => {
      if (command === 'documents_set_open_files') {
        return { success: true }
      }
      return undefined
    },
    listen: async (eventName, handler) => {
      if (eventName === 'document:external-change') {
        externalChangeListeners.add(handler)
        return () => {
          externalChangeListeners.delete(handler)
        }
      }
      return () => {}
    },
  })

  try {
    const { act, createElement } = await import('react')
    const { createRoot } = await import('react-dom/client')
    const { useEditorStore } = await import('../src/stores/editor.store.ts')
    const { useFileSessionStore } = await import('../src/stores/file-session.store.ts')
    const { runCloseGuard } = await import('../src/lib/close-guard.ts')
    const { resolveFileConflictChoice } = await import('../src/lightweight-office/utils/save-conflict.ts')
    const { TooltipProvider } = await import('../src/components/ui/tooltip.tsx')
    const { LightweightDocumentEditor } = await import('../src/lightweight-office/LightweightDocumentEditor.tsx')

    useFileSessionStore.setState({ hydrated: true, openFiles: [], activeFile: null })
    useEditorStore.getState().setCurrentFile(null)
    useEditorStore.getState().setIsDirty(false)
    useEditorStore.getState().setEditorReady(false)

    const host = document.getElementById('root')
    root = createRoot(host)

    await act(async () => {
      root.render(createElement(TooltipProvider, null, createElement(LightweightDocumentEditor)))
    })
    await flushRender(act)

    // Open a document and mark it dirty
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/doc.md')
    })
    await flushRender(act)

    const docProps = spyRegistry.byKind.text.at(-1)
    assert.ok(docProps, 'TextEditor should render for /ws/doc.md')
    await act(async () => {
      docProps.onDirty()
    })
    await flushRender(act)
    assert.equal(useEditorStore.getState().isDirty, true)

    // -----------------------------------------------------------------------
    // 1. While conflictPrompt is open, resolveDirtyDocuments (runCloseGuard)
    //    must immediately return false and must NOT stack guardPromptTab.
    // -----------------------------------------------------------------------
    let conflictPromise1
    await act(async () => {
      conflictPromise1 = resolveFileConflictChoice({
        fileName: 'doc.md',
        filePath: '/ws/doc.md',
      })
    })
    await flushRender(act)
    assert.equal(getDialogs(document).length, 1, 'conflictPrompt dialog should be open')

    let closeAllowed = true
    await act(async () => {
      closeAllowed = await runCloseGuard(new AbortController().signal)
    })
    await flushRender(act)
    assert.equal(closeAllowed, false, 'runCloseGuard must return false while conflictPrompt is open')
    assert.equal(getDialogs(document).length, 1, 'must not stack guardPromptTab over conflictPrompt')

    // Cancel conflictPrompt -> 0 dialogs remain (no stale guardPromptTab left behind)
    const cancelConflict1 = getCancelButton(getDialogs(document)[0])
    assert.ok(cancelConflict1, 'conflictPrompt must have a cancel button')
    await act(async () => {
      cancelConflict1.click()
    })
    const resolution1 = await conflictPromise1
    await flushRender(act)
    assert.equal(resolution1, 'cancel')
    assert.equal(getDialogs(document).length, 0, 'closing conflictPrompt must leave zero dialogs')

    // After conflictPrompt closes, runCloseGuard works normally and opens guardPromptTab
    let guardPromise
    await act(async () => {
      guardPromise = runCloseGuard(new AbortController().signal)
    })
    await flushRender(act)
    assert.equal(getDialogs(document).length, 1, 'runCloseGuard should open guardPromptTab once conflictPrompt is gone')
    const cancelGuardBtn = getCancelButton(getDialogs(document)[0])
    assert.ok(cancelGuardBtn)
    await act(async () => {
      cancelGuardBtn.click()
    })
    const guardResult = await guardPromise
    await flushRender(act)
    assert.equal(guardResult, false)
    assert.equal(getDialogs(document).length, 0)

    // -----------------------------------------------------------------------
    // 2. While conflictPrompt is open, external document navigation must NOT
    //    stack navigationPrompt or leave a stale navigationPrompt afterward.
    // -----------------------------------------------------------------------
    let conflictPromise2
    await act(async () => {
      conflictPromise2 = resolveFileConflictChoice({
        fileName: 'doc.md',
        filePath: '/ws/doc.md',
      })
    })
    await flushRender(act)
    assert.equal(getDialogs(document).length, 1, 'conflictPrompt dialog should be open')

    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/other.md')
    })
    await flushRender(act)
    assert.equal(useEditorStore.getState().currentFile, '/ws/doc.md', 'navigation must stay blocked while dirty')
    assert.equal(getDialogs(document).length, 1, 'must not stack navigationPrompt while conflictPrompt is open')

    // Cancel conflictPrompt -> 0 dialogs remain (no stale navigationPrompt)
    const cancelConflict2 = getCancelButton(getDialogs(document)[0])
    assert.ok(cancelConflict2)
    await act(async () => {
      cancelConflict2.click()
    })
    const resolution2 = await conflictPromise2
    await flushRender(act)
    assert.equal(resolution2, 'cancel')
    assert.equal(getDialogs(document).length, 0, 'no stale navigationPrompt after conflictPrompt closes')

    // After conflictPrompt closes, external navigation opens navigationPrompt normally
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/other.md')
    })
    await flushRender(act)
    assert.equal(getDialogs(document).length, 1, 'navigationPrompt should open once conflictPrompt is gone')
    const cancelNavBtn = getCancelButton(getDialogs(document)[0])
    assert.ok(cancelNavBtn)
    await act(async () => {
      cancelNavBtn.click()
    })
    await flushRender(act)
    assert.equal(getDialogs(document).length, 0)

    // Clean up /ws/doc.md dirty flag before Save As merge test
    await act(async () => {
      spyRegistry.byKind.text.at(-1).onSaveSuccess()
    })
    await flushRender(act)

    // -----------------------------------------------------------------------
    // 3. Save As merging into an existing open tab clears externalChangeNotices
    //    on the merged target tab while preserving unrelated tabs' notices.
    // -----------------------------------------------------------------------
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/source.md')
    })
    await flushRender(act)
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/target.md')
    })
    await flushRender(act)
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/unrelated.md')
    })
    await flushRender(act)

    assert.ok(externalChangeListeners.size >= 1, 'document:external-change listener must be registered')
    const emitExternalChange = (filePath) => {
      for (const listener of externalChangeListeners) {
        listener({
          event: 'document:external-change',
          id: 1,
          payload: { path: filePath, sourceWindow: 'win-other', source: 'save', action: 'write' },
        })
      }
    }

    await act(async () => {
      emitExternalChange('/ws/source.md')
      emitExternalChange('/ws/target.md')
      emitExternalChange('/ws/unrelated.md')
    })
    await flushRender(act)

    // Verify /ws/target.md currently shows the external change banner
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/target.md')
    })
    await flushRender(act)
    assert.ok(
      document.querySelector('[data-testid="external-change-reload-btn"]'),
      'target.md should display external change banner before Save As merge',
    )

    // Switch to /ws/source.md, mark dirty, and Save As merge into /ws/target.md
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/source.md')
    })
    await flushRender(act)
    assert.ok(
      document.querySelector('[data-testid="external-change-reload-btn"]'),
      'source.md should display external change banner before Save As merge',
    )
    const sourceProps = spyRegistry.byKind.text.at(-1)
    assert.equal(sourceProps.filePath, '/ws/source.md')

    await act(async () => {
      sourceProps.onDirty()
    })
    await flushRender(act)

    await act(async () => {
      sourceProps.onSaveSuccess('/ws/target.md')
      useEditorStore.getState().setCurrentFile('/ws/target.md')
    })
    await flushRender(act)

    assert.equal(useEditorStore.getState().currentFile, '/ws/target.md')
    assert.equal(
      document.querySelector('[data-testid="external-change-reload-btn"]'),
      null,
      'merged target tab must have its externalChangeNotices entry cleared after Save As merge',
    )

    // Unrelated tab must keep its external change banner intact
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/unrelated.md')
    })
    await flushRender(act)
    assert.ok(
      document.querySelector('[data-testid="external-change-reload-btn"]'),
      'unrelated tab must retain its external change banner after Save As merge of other tabs',
    )

    // Save As to a brand-new path (mergedTargetTabId === null) clears source notice without affecting unrelated tab
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/target.md')
    })
    await flushRender(act)
    await act(async () => {
      emitExternalChange('/ws/target.md')
    })
    await flushRender(act)
    assert.ok(document.querySelector('[data-testid="external-change-reload-btn"]'))

    const targetProps = spyRegistry.byKind.text.at(-1)
    await act(async () => {
      targetProps.onDirty()
    })
    await act(async () => {
      targetProps.onSaveSuccess('/ws/brand-new.md')
      useEditorStore.getState().setCurrentFile('/ws/brand-new.md')
    })
    await flushRender(act)
    assert.equal(
      document.querySelector('[data-testid="external-change-reload-btn"]'),
      null,
      'in-place Save As to new path must clear source tab external change notice',
    )

    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/unrelated.md')
    })
    await flushRender(act)
    assert.ok(
      document.querySelector('[data-testid="external-change-reload-btn"]'),
      'unrelated tab notice must still be intact after Save As to new path',
    )

    assert.ok(getTabButtons(document).length >= 2)
    console.log('test-shell-conflict-guard-and-merge-notice: all checks passed')
  } finally {
    if (root) {
      const { act } = await import('react')
      await act(async () => {
        root.unmount()
      })
    }
    configureTauriBindings(undefined)
    hooks.deregister()
    delete globalThis.__shellConflictGuardSpy
    env.cleanup()
  }
}

run().catch((error) => {
  console.error(error)
  process.exit(1)
})
