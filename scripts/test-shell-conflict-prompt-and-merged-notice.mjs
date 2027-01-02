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
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function getDialogs(doc) {
  return [...doc.querySelectorAll('[role="dialog"]')]
}

function getTabButtons(doc) {
  return [...doc.querySelectorAll('[data-testid="shell-document-tab-bar"] [role="tab"]')]
}

function findDialogButton(dialog, pattern, excludePattern) {
  return [...dialog.querySelectorAll('button')].find((btn) => {
    const text = btn.textContent ?? ''
    if (!pattern.test(text)) return false
    if (excludePattern && excludePattern.test(text)) return false
    return true
  })
}

async function run() {
  const env = setupDom()
  let root = null
  const activeListeners = new Map()

  const { configureTauriBindings } = await import('../src/platform/index.ts')
  configureTauriBindings({
    invoke: async (command) => {
      if (command === 'documents_set_open_files') {
        return { success: true }
      }
      throw new Error(`Unexpected Tauri invoke in shell conflict guard test: ${command}`)
    },
    listen: async (eventName, handler) => {
      let set = activeListeners.get(eventName)
      if (!set) {
        set = new Set()
        activeListeners.set(eventName, set)
      }
      set.add(handler)
      return () => {
        set?.delete(handler)
      }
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

    // -----------------------------------------------------------------------
    // 1. Open dirty tab /ws/alpha.md and open conflictPrompt:
    //    a) runCloseGuard must return false and NOT render guardPromptTab
    //    b) external navigation (setCurrentFile) must NOT render navigationPrompt
    // -----------------------------------------------------------------------
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/alpha.md')
    })
    await flushRender(act)

    const alphaProps = spyRegistry.byKind.text.at(-1)
    assert.ok(alphaProps, 'TextEditor must render for /ws/alpha.md')

    await act(async () => {
      alphaProps.onDirty()
    })
    await flushRender(act)
    assert.equal(useEditorStore.getState().isDirty, true)

    let conflictChoicePromise = null
    await act(async () => {
      conflictChoicePromise = resolveFileConflictChoice({
        fileName: 'alpha.md',
        filePath: '/ws/alpha.md',
      })
    })
    await flushRender(act)
    assert.equal(getDialogs(document).length, 1, 'conflictPrompt should render exactly 1 dialog')

    // 1a. Trigger close/quit guard while conflictPrompt is open
    const closeController = new AbortController()
    let closeAllowed = null
    await act(async () => {
      closeAllowed = await runCloseGuard(closeController.signal)
    })
    await flushRender(act)
    assert.equal(closeAllowed, false, 'resolveDirtyDocuments must return false while conflictPrompt is open')
    assert.equal(getDialogs(document).length, 1, 'guardPromptTab must NOT stack on top of conflictPrompt')

    // 1b. Trigger external document navigation while conflictPrompt is open
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/external-open.md')
    })
    await flushRender(act)
    assert.equal(useEditorStore.getState().currentFile, '/ws/alpha.md', 'navigation should be intercepted while dirty')
    assert.equal(getDialogs(document).length, 1, 'navigationPrompt must NOT stack on top of conflictPrompt')

    // Dismiss conflictPrompt with cancel (header close button) -> 0 dialogs remain (no stale guard or navigation prompt)
    const cancelBtn1 = getDialogs(document)[0].querySelector('header button')
    assert.ok(cancelBtn1, 'conflictPrompt close/cancel button must exist')
    await act(async () => {
      cancelBtn1.click()
    })
    await flushRender(act)
    assert.equal(await conflictChoicePromise, 'cancel')
    assert.equal(getDialogs(document).length, 0, 'closing conflictPrompt must leave zero lingering dialogs')

    // -----------------------------------------------------------------------
    // 2. Normal sequential flow regression: guardPromptTab -> Save -> conflictPrompt -> Overwrite
    //    must still succeed and resolve runCloseGuard to true.
    // -----------------------------------------------------------------------
    const latestAlphaProps = spyRegistry.byKind.text.at(-1)
    await act(async () => {
      latestAlphaProps.onRegisterSave(async () => {
        const decision = await resolveFileConflictChoice({
          fileName: 'alpha.md',
          filePath: '/ws/alpha.md',
        })
        if (decision === 'overwrite') {
          latestAlphaProps.onSaveSuccess()
        }
      })
    })
    await flushRender(act)

    const seqController = new AbortController()
    let seqGuardPromise = null
    await act(async () => {
      seqGuardPromise = runCloseGuard(seqController.signal)
    })
    await flushRender(act)
    assert.equal(getDialogs(document).length, 1, 'guardPromptTab should open when no conflictPrompt is active')

    const guardSaveBtn = findDialogButton(getDialogs(document)[0], /保存|Save/i, /不保存|Don't/i)
    assert.ok(guardSaveBtn, 'guardPromptTab Save button must exist')
    await act(async () => {
      guardSaveBtn.click()
    })
    await flushRender(act)

    // Conflict dialog should now be open; click Overwrite (primary button of conflict dialog)
    const dialogsDuringSeq = getDialogs(document)
    const conflictDialog = dialogsDuringSeq.at(-1)
    assert.ok(conflictDialog, 'conflictPrompt should open during guard Save')
    const overwriteBtn = findDialogButton(conflictDialog, /覆盖|Overwrite/i)
    assert.ok(overwriteBtn, 'conflictPrompt Overwrite button must exist')
    await act(async () => {
      overwriteBtn.click()
    })
    await flushRender(act)

    assert.equal(await seqGuardPromise, true, 'sequential guard -> Save -> conflict Overwrite must resolve true')
    assert.equal(getDialogs(document).length, 0, 'all dialogs must close after sequential flow completes')
    assert.equal(useEditorStore.getState().isDirty, false)

    // -----------------------------------------------------------------------
    // 3. Save As merging into an already-open tab with an external-change notice
    //    must clear the merged target tab's notice while preserving unrelated tabs.
    // -----------------------------------------------------------------------
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/b.md')
    })
    await flushRender(act)
    await act(async () => {
      useEditorStore.getState().setCurrentFile('/ws/c.md')
    })
    await flushRender(act)
    assert.equal(getTabButtons(document).length, 3, 'alpha.md, b.md, and c.md should be open')

    const externalListeners = activeListeners.get('document:external-change')
    assert.ok(externalListeners && externalListeners.size > 0, 'document:external-change listener must be registered')
    const emitExternalChange = (filePath) => {
      for (const listener of externalListeners) {
        listener({
          event: 'document:external-change',
          id: 1,
          payload: { path: filePath, sourceWindow: 'win-2', source: 'save', action: 'write' },
        })
      }
    }

    await act(async () => {
      emitExternalChange('/ws/b.md')
      emitExternalChange('/ws/c.md')
    })
    await flushRender(act)

    // Active tab is c.md -> external change banner should be visible
    assert.ok(
      document.querySelector('[data-testid="external-change-reload-btn"]'),
      'c.md should show external change banner',
    )

    // Switch to b.md -> external change banner should be visible
    await act(async () => {
      getTabButtons(document)[1].click()
    })
    await flushRender(act)
    assert.equal(useEditorStore.getState().currentFile, '/ws/b.md')
    assert.ok(
      document.querySelector('[data-testid="external-change-reload-btn"]'),
      'b.md should show external change banner before Save As merge',
    )

    // Switch to alpha.md, mark dirty, and Save As merge into /ws/b.md
    await act(async () => {
      getTabButtons(document)[0].click()
    })
    await flushRender(act)
    assert.equal(useEditorStore.getState().currentFile, '/ws/alpha.md')

    const sourceProps = spyRegistry.byKind.text.at(-1)
    assert.equal(sourceProps.filePath, '/ws/alpha.md')
    await act(async () => {
      sourceProps.onDirty()
    })
    await flushRender(act)

    await act(async () => {
      sourceProps.onSaveSuccess('/ws/b.md')
      useEditorStore.getState().setCurrentFile('/ws/b.md')
    })
    await flushRender(act)

    assert.equal(getTabButtons(document).length, 2, 'alpha.md should merge into b.md leaving 2 tabs')
    assert.equal(useEditorStore.getState().currentFile, '/ws/b.md')
    assert.equal(
      document.querySelector('[data-testid="external-change-reload-btn"]'),
      null,
      'merged target tab b.md must have its stale external change banner cleared',
    )

    // Switch to unrelated tab c.md -> its external change banner must remain intact
    await act(async () => {
      getTabButtons(document)[1].click()
    })
    await flushRender(act)
    assert.equal(useEditorStore.getState().currentFile, '/ws/c.md')
    assert.ok(
      document.querySelector('[data-testid="external-change-reload-btn"]'),
      'unrelated tab c.md must retain its external change banner after Save As merge',
    )

    // Save As to a new path (mergedTargetTabId === null) clears source notice without affecting c.md
    await act(async () => {
      getTabButtons(document)[0].click()
    })
    await flushRender(act)
    await act(async () => {
      emitExternalChange('/ws/b.md')
    })
    await flushRender(act)
    assert.ok(
      document.querySelector('[data-testid="external-change-reload-btn"]'),
      'b.md should show external change banner before non-merged Save As',
    )
    const bProps = spyRegistry.byKind.text.at(-1)
    assert.equal(bProps.filePath, '/ws/b.md')
    await act(async () => {
      bProps.onDirty()
    })
    await flushRender(act)
    await act(async () => {
      bProps.onSaveSuccess('/ws/d.md')
      useEditorStore.getState().setCurrentFile('/ws/d.md')
    })
    await flushRender(act)
    assert.equal(
      document.querySelector('[data-testid="external-change-reload-btn"]'),
      null,
      'non-merged Save As must clear source tab external change banner',
    )
    await act(async () => {
      getTabButtons(document)[1].click()
    })
    await flushRender(act)
    assert.equal(useEditorStore.getState().currentFile, '/ws/c.md')
    assert.ok(
      document.querySelector('[data-testid="external-change-reload-btn"]'),
      'unrelated tab c.md must still retain its external change banner after non-merged Save As',
    )

    console.log('shell conflict prompt guard and merged external notice tests passed')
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
